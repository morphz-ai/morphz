use super::*;

#[test]
fn delta_work_settles_only_after_dialogue_and_new_destructive_maintenance() {
    let mut policy = crate::config::SessionPostureConfig::default();
    let mut state = SessionPostureState::default();
    let mut mind = crate::context_state::MindState {
        version: 7,
        ..Default::default()
    };
    mind.retired.insert("old".into());
    mind.mutation_clocks
        .lifecycle_versions
        .insert("old".into(), 7);
    state.note_work(Some(("project", 7)));
    let later = Utc::now() + chrono::Duration::days(1);
    assert!(state.work_expired(later, policy.idle_ttl_secs));
    assert!(state.observe(10));
    assert!(!state.observe(9));
    mind.version = 8;
    for _ in 0..8 {
        assert_eq!(state.finish_dialogue(&policy, Some(("project", 7))), None);
        assert!(!state.maintenance_boundary(&policy, "project", &mind));
    }
    mind.mutation_clocks
        .lifecycle_versions
        .insert("protected".into(), 8);
    assert!(!state.maintenance_boundary(&policy, "project", &mind));
    mind.retired.insert("cleared".into());
    mind.mutation_clocks
        .lifecycle_versions
        .insert("cleared".into(), 8);
    assert!(!state.maintenance_boundary(&policy, "another", &mind));
    assert!(state.maintenance_boundary(&policy, "project", &mind));
    let mut busy = state.clone();
    busy.note_work(Some(("project", 7)));
    assert!(!busy.maintenance_boundary(&policy, "project", &mind));
    assert_eq!(state.settle(), 8);
    assert_eq!(state.posture, SessionPosture::Chat);
    assert!(!state.maintenance_boundary(&policy, "project", &mind));
    state.note_work(Some(("project", 8)));
    mind.version = 9;
    mind.mutation_clocks.global_barrier_version = 9;
    // Finishing the work root cannot undo a retirement followed by work.
    assert_eq!(state.finish_dialogue(&policy, Some(("project", 7))), None);
    assert_eq!(state.consecutive_pure_chat_turns, 0);
    assert_eq!(state.delta_boundary, Some(("project".into(), 8)));
    assert!(state.observe(11));
    assert_eq!(state.finish_dialogue(&policy, Some(("project", 8))), None);
    assert!(!state.maintenance_boundary(&policy, "project", &mind));
    assert!(state.observe(12));
    assert_eq!(state.finish_dialogue(&policy, Some(("project", 8))), None);
    assert!(state.maintenance_boundary(&policy, "project", &mind));
    policy.pure_chat_turns_to_settle = 0;
    assert!(!state.maintenance_boundary(&policy, "project", &mind));
}

#[test]
fn delta_chat_threshold_is_a_minimum_at_a_destructive_boundary() {
    for minimum in 2..=5 {
        let policy = crate::config::SessionPostureConfig {
            pure_chat_turns_to_settle: minimum,
            ..Default::default()
        };
        let mut state = SessionPostureState::default();
        state.note_work(Some(("project", 7)));
        let mut mind = crate::context_state::MindState {
            version: 8,
            ..Default::default()
        };
        for turn in 1..=minimum {
            assert!(state.observe(u64::from(turn)));
            assert_eq!(state.finish_dialogue(&policy, Some(("project", 7))), None);
            mind.mutation_clocks.global_barrier_version = 0;
            assert!(!state.maintenance_boundary(&policy, "project", &mind));
            mind.mutation_clocks.global_barrier_version = 8;
            assert_eq!(
                state.maintenance_boundary(&policy, "project", &mind),
                turn == minimum
            );
        }
        state.note_work(Some(("project", 7)));
        assert!(!state.maintenance_boundary(&policy, "project", &mind));
    }
}

#[test]
fn full_transport_keeps_configured_dialogue_and_idle_rules() {
    let mut policy = crate::config::SessionPostureConfig::default();
    let mut state = SessionPostureState::default();
    state.note_work(None);
    assert_eq!(state.finish_dialogue(&policy, None), None);
    assert_eq!(state.finish_dialogue(&policy, None), Some(2));
    assert_eq!(state.posture, SessionPosture::Chat);
    state.note_work(None);
    policy.pure_chat_turns_to_settle = 0;
    for _ in 0..4 {
        assert!(state.finish_dialogue(&policy, None).is_none());
    }
    assert!(!state.work_expired(Utc::now() + chrono::Duration::days(1), 0));
}

#[test]
fn delta_read_table_projection_never_reinterprets_prose_partial_or_unsuccessful_outputs() {
    let rows = (1..=12)
        .map(|n| json!({"row":n,"values":["00",n.to_string()]}))
        .collect::<Vec<_>>();
    let text=json!({"kind":"resource_read","view":"rows","ref":{"id":"a","source":"workspace:t","revision":"a1"},"complete":true,"next":null,"content":{"rows":rows}}).to_string();
    let mut result = receipt_delta_test_observation("read", 3);
    result.tool_status = Some("success".into());
    result.preview = text.clone();
    result.total_chars = text.chars().count();
    result.visible_chars = result.total_chars;
    let content = |row: &ContextObservation| {
        let form = crate::orchestrator::context::render_context_delta_observation(row);
        let SExpr::Atom(value) = form.get_path(&["content", "text"]).unwrap() else {
            panic!()
        };
        value.clone()
    };
    let compact = content(&result);
    assert!(compact.contains("rows_csv") && compact.len() < text.len());
    assert_eq!(result.preview, text);
    for update in 0..6 {
        let mut row = result.clone();
        match update {
            0 => row.kind = "user_message".into(),
            1 => row.tool_name = Some("exec".into()),
            2 => row.tool_status = Some("failed".into()),
            3 => row.truncated = true,
            4 => row.representation = "preview".into(),
            _ => row.visible_chars -= 1,
        }
        assert_eq!(content(&row), text);
    }
}

#[test]
fn continuation_budget_uses_final_peer_projection_and_only_native_results() {
    let mut peer = receipt_delta_test_observation("shared", 1);
    peer.session_id = Some("other".into());
    peer.kind = crate::event::TYPE_USER_MESSAGE.into();
    peer.topic = "chat/user_message".into();
    peer.io_message = Some(crate::session_io::Message::chat("original".into()));
    peer.truncated = true;
    peer.representation = "preview".into();
    let local = receipt_delta_test_observation("previous", 2);
    let result = receipt_delta_test_observation("native", 3);
    let newer = receipt_delta_test_observation("later", 4);
    let mut delta = vec![local.clone(), result.clone(), newer.clone()];
    let delivered = HashSet::from([result.id.clone()]);
    let canonical = [peer.clone(), local.clone(), newer.clone()];
    align_continuation_sources(&mut delta, &canonical, "s", &BTreeSet::new(), &delivered);
    let ids = |rows: &[ContextObservation]| rows.iter().map(|r| r.id.clone()).collect::<Vec<_>>();
    assert_eq!(ids(&delta), ["shared", "previous", "native", "later"]);
    assert!(delta[0].truncated);
    let digest = bind_user_text_projection("d".into(), &canonical, &mut delta);
    assert_ne!(digest, "d");
    assert_eq!(ids(&delta), ["shared", "previous", "native", "later"]);

    // The reverse transition cannot authorize a stale peer, a retired
    // receipt, a foreign result, or a non-tool row from the first view.
    let mut foreign = receipt_delta_test_observation("foreign", 5);
    foreign.session_id = Some("other".into());
    delta.push(foreign.clone());
    let mut input = peer;
    input.id = "question".into();
    input.session_id = Some("s".into());
    delta.push(input);
    let delivered = HashSet::from([result.id.clone(), foreign.id, "question".into()]);
    let retired = BTreeSet::from([result.id]);
    align_continuation_sources(&mut delta, &[local, newer], "s", &retired, &delivered);
    assert_eq!(ids(&delta), ["previous", "later"]);
}

#[test]
fn delta_projection_tracks_reference_only_user_rows_even_with_tool_continuations() {
    let mut full = receipt_delta_test_observation("u", 2);
    full.kind = crate::event::TYPE_USER_MESSAGE.into();
    full.topic = "chat/user_message".into();
    full.io_message = Some(crate::session_io::Message::chat("visible".into()));
    let mut preview = full.clone();
    preview.truncated = true;
    preview.representation = "preview".into();
    let mut delta = vec![full.clone(), receipt_delta_test_observation("tool", 3)];
    let key = bind_user_text_projection("base".into(), std::slice::from_ref(&preview), &mut delta);
    assert_ne!(key, "base");
    assert!(delta[0].truncated);
    assert_eq!(delta[1].id, "tool");
    assert_eq!(
        key,
        bind_user_text_projection("base".into(), &[preview], &mut delta)
    );
    assert_eq!(
        bind_user_text_projection("base".into(), &[full], &mut delta),
        "base"
    );
    assert!(!delta[0].truncated);
}

#[test]
fn delegate_dedup_preserves_separate_model_and_effort_experiments() {
    let key =
        |value: serde_json::Value| super::normalized_delegate_key(&value.to_string()).unwrap();
    let baseline = key(json!({"task":"test","model":"a","reasoning_effort":"low"}));
    assert_eq!(
        baseline,
        key(json!({"task":"test","model_alias":" a ","reasoning_effort":"low"}))
    );
    assert_ne!(
        baseline,
        key(json!({"task":"test","model":"b","reasoning_effort":"low"}))
    );
    assert_ne!(
        baseline,
        key(json!({"task":"test","model":"a","reasoning_effort":"high"}))
    );
}

#[test]
fn infer_recovery_hints_never_replace_durable_authority() {
    let persisted = crate::event::Event::new(
        "infer-event".into(),
        "Runtime".into(),
        crate::event::TYPE_INFER_REQUEST.into(),
        "runtime/infer_request".into(),
        json!({"objective_id":"o", "objective_evaluation_id":"e", "plan_execution_id":"p"})
            .as_object()
            .unwrap()
            .clone(),
    );
    assert!(super::infer_dispatch_payload_matches(
        &persisted, &persisted, "a"
    ));
    let mut recovered = persisted.clone();
    recovered
        .payload
        .insert("runtime_recovery_activation_id".into(), json!("a"));
    recovered
        .payload
        .insert("runtime_force_evaluation".into(), json!(true));
    assert!(super::infer_dispatch_payload_matches(
        &persisted, &recovered, "a"
    ));
    for (key, value) in [
        ("runtime_recovery_activation_id", json!("other")),
        ("runtime_force_evaluation", json!(false)),
        ("objective_id", json!("other")),
        ("objective_evaluation_id", json!("other")),
        ("plan_execution_id", json!("other")),
        ("extra", json!(true)),
    ] {
        let mut invalid = recovered.clone();
        invalid.payload.insert(key.into(), value);
        assert!(
            !super::infer_dispatch_payload_matches(&persisted, &invalid, "a"),
            "{key}"
        );
    }
}

#[test]
fn model_binding_failures_keep_provider_and_runtime_boundaries_distinct() {
    let unavailable = model_binding_completion_error(
        ModelAttemptBindingError::account_unavailable("no selectable account"),
    );
    assert_eq!(unavailable.origin, ModelCompletionErrorOrigin::Provider);
    assert_eq!(unavailable.failure().kind, ModelFailureKind::Authentication);

    let configuration =
        model_binding_completion_error(ModelAttemptBindingError::configuration("unknown route"));
    assert_eq!(configuration.origin, ModelCompletionErrorOrigin::Provider);
    assert_eq!(
        configuration.failure().kind,
        ModelFailureKind::ProviderConfiguration
    );
    assert!(!configuration.failure().kind.uses_provider_recovery());
    assert!(configuration.failure().kind.requires_configuration());

    let runtime =
        model_binding_completion_error(ModelAttemptBindingError::runtime("store unavailable"));
    assert_eq!(runtime.origin, ModelCompletionErrorOrigin::RuntimeInternal);
}

#[tokio::test]
async fn approval_request_recovery_restores_occurrence_without_hiding_content_conflicts() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("approval-request-recovery.db");
    let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let mut original = Event::new(
        "approval_requested_test".into(),
        "System-ApprovalAuthority".into(),
        "approval_requested".into(),
        "runtime/approval_requested".into(),
        json!({"approval_id":"test", "requested":{"write_roots":["/project"]},
            "principal_id":"alice", "attempt_id":"activation-test"})
        .as_object()
        .unwrap()
        .clone(),
    );
    original.timestamp -= chrono::Duration::minutes(5);
    assert_eq!(
        super::restore_approval_request_event(&store, original.clone())
            .await
            .unwrap(),
        original
    );
    store.append(original.clone()).await.unwrap();
    drop(store);
    let restarted = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let mut reconstructed = original.clone();
    reconstructed.timestamp = chrono::Utc::now();
    assert_ne!(reconstructed.timestamp, original.timestamp);
    let restored = super::restore_approval_request_event(&restarted, reconstructed.clone())
        .await
        .unwrap();
    assert_eq!(restored.timestamp, original.timestamp);
    assert!(restored.sequence.is_some());
    restarted.append(restored.clone()).await.unwrap();
    let persisted = restarted
        .query(QueryFilter {
            event_id: Some(original.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(persisted, vec![restored]);
    for (key, value) in [
        ("requested", json!({"write_roots":["/"]})),
        ("principal_id", json!("bob")),
        ("attempt_id", json!("different-activation")),
    ] {
        let mut conflict = reconstructed.clone();
        conflict.payload.insert(key.into(), value);
        assert!(super::restore_approval_request_event(&restarted, conflict)
            .await
            .is_err());
    }
    for field in ["actor", "topic", "type"] {
        let mut conflict = reconstructed.clone();
        match field {
            "actor" => conflict.actor = "different".into(),
            "topic" => conflict.topic = "different".into(),
            _ => conflict.event_type = "different".into(),
        }
        assert!(super::restore_approval_request_event(&restarted, conflict)
            .await
            .is_err());
    }

    // Legacy row without `"status"` must match a reconstructed request event with `"status": "pending_auto"`.
    let mut with_status = reconstructed.clone();
    with_status
        .payload
        .insert("status".into(), json!("pending_auto"));
    let restored_legacy = super::restore_approval_request_event(&restarted, with_status)
        .await
        .unwrap();
    assert!(!restored_legacy.payload.contains_key("status"));

    // Persisted `"pending_human"` status (e.g. after escalation) must be preserved when recovery reconstructs `"pending_auto"`.
    let mut escalated_orig = original.clone();
    escalated_orig.id = "approval_requested_escalated_r5".into();
    escalated_orig
        .payload
        .insert("status".into(), json!("pending_human"));
    restarted.append(escalated_orig.clone()).await.unwrap();
    let mut escalated_recon = escalated_orig.clone();
    escalated_recon.timestamp = chrono::Utc::now();
    escalated_recon
        .payload
        .insert("status".into(), json!("pending_auto"));
    let restored_escalated = super::restore_approval_request_event(&restarted, escalated_recon)
        .await
        .unwrap();
    assert_eq!(
        restored_escalated
            .payload
            .get("status")
            .and_then(|v| v.as_str()),
        Some("pending_human")
    );
}

#[tokio::test]
async fn objective_approval_scope_follows_only_durable_supervision_lineage() {
    let tmp = TempDir::new().unwrap();
    let store = SqliteStore::new(tmp.path().join("approval-objective.db").to_str().unwrap())
        .await
        .unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-approval-objective".to_string(),
                title: "Approval Objective Agent".to_string(),
                root_context_id: "context-approval-objective".to_string(),
            },
            NewCognitiveContext {
                id: "context-approval-objective".to_string(),
                agent_id: "agent-approval-objective".to_string(),
                title: "Approval Objective Context".to_string(),
            },
            NewSession {
                id: "session-approval-objective".to_string(),
                agent_id: "agent-approval-objective".to_string(),
                context_id: "context-approval-objective".to_string(),
                parent_session_id: None,
                title: "Approval Objective Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-approval-scope".to_string(),
            agent_id: "agent-approval-objective".to_string(),
            context_id: "context-approval-objective".to_string(),
            coordinator_session_id: "session-approval-objective".to_string(),
            delivery_session_id: "session-approval-objective".to_string(),
            parent_objective_id: None,
            source_event_id: "source-approval-objective".to_string(),
            initiating_principal_id: Some("principal-approval-objective".to_string()),
            stated_objective: "exercise objective-scoped approval".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let new_thread = |id: &str, supervision| NewThread {
        response_annotations: ResponseAnnotationProtocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: id.to_string(),
        agent_id: "agent-approval-objective".to_string(),
        context_id: "context-approval-objective".to_string(),
        session_id: "session-approval-objective".to_string(),
        initiating_principal_id: Some("principal-approval-objective".to_string()),
        root_turn_id: format!("root-{id}"),
        kind: ThreadKind::Execution,
        executor_kind: "self".to_string(),
        executor_id: None,
        target_id: None,
        supervision,
    };
    let primary = store
        .ensure_thread(new_thread(
            "thread-objective-primary",
            crate::memory::ThreadSupervision::objective_primary_execution(
                "objective-approval-scope",
                1,
            ),
        ))
        .await
        .unwrap();
    let child = store
        .ensure_thread(new_thread(
            "thread-objective-child",
            crate::memory::ThreadSupervision::attached(
                primary.id.clone(),
                primary.generation,
                "evaluation-objective-child",
            ),
        ))
        .await
        .unwrap();
    let unrelated = store
        .ensure_thread(new_thread(
            "thread-unrelated",
            crate::memory::ThreadSupervision::legacy(),
        ))
        .await
        .unwrap();

    let runtime_store = &store as &dyn crate::memory::RuntimeStore;
    assert_eq!(
        active_objective_scope_id(Some(runtime_store), &primary)
            .await
            .unwrap()
            .as_deref(),
        Some("objective-approval-scope")
    );
    assert_eq!(
        active_objective_scope_id(Some(runtime_store), &child)
            .await
            .unwrap()
            .as_deref(),
        Some("objective-approval-scope")
    );
    assert_eq!(
        active_objective_scope_id(Some(runtime_store), &unrelated)
            .await
            .unwrap(),
        None
    );
}
#[test]
fn attached_delegation_preserves_the_exact_causal_return_route() {
    let request = Event::new(
        "delegate_request_1".to_string(),
        "Parent-Agent".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/delegate".to_string(),
        json!({
            "mode": "attached",
            "thread_id": "scheduled-thread",
            "activation_id": "scheduled-activation",
            "root_turn_id": "scheduled-root"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let route = attached_delegation_return_route(&request).unwrap().unwrap();
    assert_eq!(route.thread_id, "scheduled-thread");
    assert_eq!(route.activation_id, "scheduled-activation");
    assert_eq!(route.root_turn_id, "scheduled-root");

    let mut detached = request;
    detached
        .payload
        .insert("mode".to_string(), json!("detached"));
    assert!(attached_delegation_return_route(&detached)
        .unwrap()
        .is_none());
}

#[test]
fn tool_status_classification_writes_english_and_reads_legacy_prefixes() {
    for text in [
        "Tool execution failed: invalid input",
        "Execution failed: invalid input",
        "System error: read failed because the file does not exist",
        "System error: the permission policy rejected the read path",
        "System error: permission denied while reading file",
        "执行失败: historical value",
        "系统报错: historical value",
        "系统报错：historical value",
    ] {
        assert_eq!(infer_tool_status(text), "error");
    }
    assert_eq!(
        infer_tool_status("Tool execution timed out after 30 seconds"),
        "timeout"
    );
    assert_eq!(
        infer_tool_status("Tool execution rejected: unavailable"),
        "rejected"
    );
    assert_eq!(infer_tool_status("result"), "success");
}

#[test]
fn scheduler_audit_invalidation_ignores_model_telemetry_but_keeps_causal_events() {
    let event = |topic: &str| {
        Event::new(
            format!("event-{topic}"),
            "Runtime".to_string(),
            "runtime_control".to_string(),
            topic.to_string(),
            json!({ "context_id": "context-a" })
                .as_object()
                .unwrap()
                .clone(),
        )
    };
    assert!(!scheduler_audit_event(&event("runtime/model_stream")));
    assert!(!scheduler_audit_event(&event("chat/progress")));
    assert!(scheduler_audit_event(&event("chat/user_message")));
    assert!(scheduler_audit_event(&event("runtime/thread_terminal")));

    let mut group_result = event("chat/tool_output");
    group_result.id = "output_activation-a_call-a".to_string();
    group_result
        .payload
        .insert("action_group_id".to_string(), json!("group-a"));
    group_result
        .payload
        .insert("tool_call_id".to_string(), json!("call-a"));
    assert_eq!(action_group_reconcile_id(&group_result), Some("group-a"));
    assert_eq!(action_group_reconcile_id(&event("chat/user_message")), None);

    let mut missing_context = event("runtime/thread_terminal");
    missing_context.payload.remove("context_id");
    assert!(!scheduler_audit_event(&missing_context));
}

#[test]
fn provider_delivery_retry_uses_bounded_exponential_backoff() {
    assert_eq!(provider_delivery_retry_delay(0).as_secs(), 1);
    assert_eq!(provider_delivery_retry_delay(1).as_secs(), 1);
    assert_eq!(provider_delivery_retry_delay(2).as_secs(), 2);
    assert_eq!(provider_delivery_retry_delay(5).as_secs(), 16);
    assert_eq!(provider_delivery_retry_delay(6).as_secs(), 30);
    assert_eq!(provider_delivery_retry_delay(u32::MAX).as_secs(), 30);
}

#[test]
fn open_provider_circuit_admits_only_explicit_dialogue_probes() {
    let retry_at = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    let mut state = ProviderCircuitState {
        phase: ProviderCircuitPhase::Open,
        consecutive_failures: 3,
        generation: 7,
        retry_at,
        health_probe_account: None,
        waiting_contexts: HashSet::new(),
    };

    assert!(matches!(
        decide_provider_circuit_admission(
            &mut state,
            "context-automatic",
            false,
            tokio::time::Instant::now(),
        ),
        ProviderCircuitAdmission::Rejected { .. }
    ));
    assert_eq!(state.consecutive_failures, 3);
    assert_eq!(state.generation, 7);
    assert!(state.waiting_contexts.contains("context-automatic"));

    assert_eq!(
        decide_provider_circuit_admission(
            &mut state,
            "context-user-retry",
            true,
            tokio::time::Instant::now(),
        ),
        ProviderCircuitAdmission::ExplicitDialogueProbe
    );
    assert!(state.waiting_contexts.contains("context-user-retry"));

    state.phase = ProviderCircuitPhase::Confirming;
    assert_eq!(
        decide_provider_circuit_admission(
            &mut state,
            "context-confirming",
            false,
            tokio::time::Instant::now(),
        ),
        ProviderCircuitAdmission::Allowed
    );
}

#[tokio::test]
async fn provider_wait_resources_admission_rejection_retains_the_exact_blocked_route() {
    struct AdmissionClient(AtomicUsize);

    #[async_trait::async_trait]
    impl crate::llm::Client for AdmissionClient {
        fn provider_resource_key(&self) -> String {
            "model-route:unrelated-process-default".into()
        }

        fn provider_resource_key_for_requested_model(&self, _: Option<&str>) -> String {
            "model-route:requested".into()
        }

        async fn bind_requested_model_attempt(
            &self,
            request: &crate::llm::ModelRequestContext,
            requested: Option<&str>,
        ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(ModelAttemptBinding {
                requested_alias: requested.unwrap().into(),
                route_id: "bound-route".into(),
                route_revision: "test-v1".into(),
                provider_instance_id: "model-route:bound".into(),
                auth_account_id: "agent-owned-account".into(),
                physical_model: "bound-physical-model".into(),
                protocol: "custom".into(),
                provider_adapter: "direct-client".into(),
                provider_adapter_version: "test".into(),
                endpoint: "http://127.0.0.1/synthetic-admission".into(),
                request_session_id: Some(request.session_id.clone()),
                capabilities: Vec::new(),
                observed_input_modalities: None,
                model_input_limits: Default::default(),
            })
        }

        async fn create_completion(
            &self,
            _: Vec<Message>,
            _: Vec<ToolDefinition>,
        ) -> Result<crate::llm::Response, DynError> {
            panic!("rejected admission must never send a Provider request")
        }
    }

    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("exact-admission.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "admission-agent".into(),
                title: "Admission Agent".into(),
                root_context_id: "admission-context".into(),
            },
            NewCognitiveContext {
                id: "admission-context".into(),
                agent_id: "admission-agent".into(),
                title: "Admission Context".into(),
            },
            NewSession {
                id: "admission-session".into(),
                agent_id: "admission-agent".into(),
                context_id: "admission-context".into(),
                parent_session_id: None,
                title: "Admission Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let config = crate::config::OrchestratorConfig::default();
    let client = Arc::new(AdmissionClient(AtomicUsize::new(0)));
    let orchestrator = Orchestrator::new_test_with_context_engine(
        Arc::new(InMemoryEventBus::new()),
        store.clone() as Arc<dyn EventStore>,
        None,
        store.clone() as Arc<dyn crate::memory::ActionGroupStore>,
        client.clone(),
        Arc::new(Registry::new()),
        config.clone(),
        Arc::new(
            ContextEngine::new(store.clone() as Arc<dyn EventStore>, config)
                .with_session_store(store.clone() as Arc<dyn crate::memory::SessionStore>),
        ),
        Arc::new(TimerEngine::new(store.clone() as Arc<dyn TimerStore>)),
        None,
    )
    .unwrap();
    orchestrator.register_session_context("admission-session", "admission-context");
    let policy = super::EffectiveModelRequestPolicy {
        model_alias: "requested".into(),
        reasoning_effort: "provider_default".into(),
        thread_control_revision: None,
        session_snapshot: crate::model_selection::SessionEvaluationSnapshot::new(
            Some("requested"),
            None,
            true,
            true,
        ),
    };
    for (resource, binding_count) in [("model-route:requested", 0), ("model-route:bound", 1)] {
        orchestrator.provider_circuits.clear();
        orchestrator.provider_circuits.insert(
            resource.into(),
            Arc::new(std::sync::Mutex::new(ProviderCircuitState {
                phase: ProviderCircuitPhase::Open,
                consecutive_failures: 3,
                generation: 1,
                retry_at: tokio::time::Instant::now() + std::time::Duration::from_secs(60),
                health_probe_account: None,
                waiting_contexts: HashSet::new(),
            })),
        );
        let result = orchestrator
            .request_model_completion_with_policy(
                "admission-session",
                "automatic-admission-attempt",
                super::ModelCompletionInput {
                    retained_images: &[],
                    peer_activations: &[],
                    history_page: None,
                    cost_view: None,
                    messages: Vec::new(),
                    tools: Vec::new(),
                    prompt_measurement: None,
                    internal_return: None,
                },
                &policy,
            )
            .await;
        let error = match result {
            Err(error) => error,
            Ok(_) => panic!("automatic work must respect the exact open circuit"),
        };
        assert_eq!(
            error.origin,
            ModelCompletionErrorOrigin::Provider,
            "{resource}: {error}"
        );
        assert_eq!(
            error.failure().kind,
            ModelFailureKind::ServerUnavailable,
            "{resource}: {error}"
        );
        assert!(error.to_string().contains("Provider circuit open"));
        assert_eq!(client.0.load(Ordering::SeqCst), binding_count);
        assert_eq!(error.provider_resource_snapshot.as_deref(), Some(resource));
        assert!(error.model_configuration_snapshot().is_none());
    }
}

#[tokio::test]
async fn provider_restart_recovery_includes_objective_owned_resource_waits() {
    let tmp = TempDir::new().unwrap();
    let store = SqliteStore::new(
        tmp.path()
            .join("provider-objective-recovery.db")
            .to_str()
            .unwrap(),
    )
    .await
    .unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "provider-recovery-agent".to_string(),
                title: "Provider Recovery Agent".to_string(),
                root_context_id: "provider-recovery-context".to_string(),
            },
            NewCognitiveContext {
                id: "provider-recovery-context".to_string(),
                agent_id: "provider-recovery-agent".to_string(),
                title: "Provider Recovery Context".to_string(),
            },
            NewSession {
                id: "provider-recovery-session".to_string(),
                agent_id: "provider-recovery-agent".to_string(),
                context_id: "provider-recovery-context".to_string(),
                parent_session_id: None,
                title: "Provider Recovery Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let objective = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "provider-recovery-objective".to_string(),
            agent_id: "provider-recovery-agent".to_string(),
            context_id: "provider-recovery-context".to_string(),
            coordinator_session_id: "provider-recovery-session".to_string(),
            delivery_session_id: "provider-recovery-session".to_string(),
            parent_objective_id: None,
            source_event_id: "provider-recovery-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "resume after Provider recovery".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    assert!(matches!(
        store
            .update_objective_state(
                &objective.id,
                objective.revision,
                ObjectiveStatus::Active,
                Some(ObjectiveWaitCondition::ResourceAvailable {
                    resource: "model-route:test".to_string(),
                }),
                Some("Provider unavailable"),
                None,
            )
            .await
            .unwrap(),
        ObjectiveMutation::Updated(_)
    ));

    let contexts = persistent_provider_wait_contexts(&store, "model-route:test")
        .await
        .unwrap();
    assert_eq!(
        contexts,
        BTreeSet::from(["provider-recovery-context".to_string()])
    );
    assert!(
        persistent_provider_wait_contexts(&store, "model-route:other")
            .await
            .unwrap()
            .is_empty()
    );
}

#[test]
fn reasoning_continuation_rebuilds_durable_restart_state_in_event_order() {
    let summary = |attempt_id: &str, text: &str| {
        Event::new(
            format!("summary-{attempt_id}"),
            "Model-Provider".to_string(),
            "runtime_control".to_string(),
            "runtime/model_reasoning_summary".to_string(),
            [
                ("attempt_id".to_string(), json!(attempt_id)),
                ("text".to_string(), json!(text)),
            ]
            .into_iter()
            .collect(),
        )
    };
    let continuation = |attempt_id: &str, count: usize, opaque: &str, model_alias: &str| {
        Event::new(
            format!("continuation-{attempt_id}"),
            "Runtime-Orchestrator".to_string(),
            "runtime_control".to_string(),
            "runtime/reasoning_continuation".to_string(),
            [
                ("attempt_id".to_string(), json!(attempt_id)),
                ("continuation_count".to_string(), json!(count)),
                ("model_alias".to_string(), json!(model_alias)),
                (
                    "provider_continuation".to_string(),
                    json!(ProviderContinuation::OpenaiResponses {
                        reasoning_items: vec![json!({
                            "type": "reasoning",
                            "id": attempt_id,
                            "encrypted_content": opaque,
                        })],
                    }),
                ),
            ]
            .into_iter()
            .collect(),
        )
    };
    let events = vec![
        summary("attempt-0", "segment one"),
        continuation("attempt-0", 1, "opaque-1", "route-a"),
        summary("attempt-1", "segment two"),
        continuation("attempt-1", 2, "opaque-2", "route-a"),
    ];

    let restored =
        durable_reasoning_continuation_state_from_events("activation-a", &events).unwrap();
    assert_eq!(restored.physical_continuations, 2);
    assert_eq!(restored.continuation_count, 2);
    assert_eq!(restored.stalled_count, 0);
    assert_eq!(restored.summaries, ["segment one", "segment two"]);
    assert_eq!(restored.last_model_alias.as_deref(), Some("route-a"));
    assert!(restored.provider_continuation_chain_complete);
    assert_eq!(restored.provider_continuations.len(), 2);
    assert!(matches!(
        &restored.provider_continuations[1],
        ProviderContinuation::OpenaiResponses { reasoning_items }
            if reasoning_items[0]["encrypted_content"] == "opaque-2"
    ));

    let switched_events = vec![
        summary("attempt-0", "segment one"),
        continuation("attempt-0", 1, "opaque-1", "route-a"),
        summary("attempt-1", "segment two"),
        continuation("attempt-1", 2, "opaque-2", "route-b"),
    ];
    let switched =
        durable_reasoning_continuation_state_from_events("activation-a", &switched_events).unwrap();
    assert!(!switched.provider_continuation_chain_complete);
    assert!(switched.provider_continuations.is_empty());
    assert_eq!(switched.summaries, ["segment one", "segment two"]);
}

#[test]
fn reasoning_continuation_restart_restores_only_latest_maintenance_generation() {
    let event = |topic: &str, id: &str, attempt_id: &str, count: Option<usize>| {
        let mut payload = serde_json::Map::from_iter([
            ("attempt_id".to_string(), json!(attempt_id)),
            ("text".to_string(), json!(id)),
        ]);
        if let Some(count) = count {
            payload.insert("continuation_count".to_string(), json!(count));
        }
        Event::new(
            id.to_string(),
            "Runtime".to_string(),
            "runtime_control".to_string(),
            topic.to_string(),
            payload,
        )
    };
    let events = vec![
        event(
            "runtime/model_reasoning_summary",
            "old-summary",
            "attempt-0",
            None,
        ),
        event(
            "runtime/reasoning_continuation",
            "old-continuation",
            "attempt-0",
            Some(1),
        ),
        event(
            "runtime/model_reasoning_summary",
            "new-summary",
            "attempt-1",
            None,
        ),
        event(
            "runtime/reasoning_continuation",
            "new-continuation",
            "attempt-1",
            Some(1),
        ),
    ];

    let restored =
        durable_reasoning_continuation_state_from_events("activation-a", &events).unwrap();
    assert_eq!(restored.physical_continuations, 2);
    assert_eq!(restored.continuation_count, 1);
    assert_eq!(restored.summaries, ["new-summary"]);
}

#[test]
fn chat_output_limit_checkpoint_restores_private_progress_and_public_prefix() {
    let checkpoint = |index: usize, reasoning: &str, text: &str| {
        Event::new(
        format!("chat-checkpoint-{index}"), "Runtime".into(), "runtime_control".into(),
        "runtime/reasoning_continuation".into(),
        json!({"attempt_id":format!("chat-attempt-{index}"),"continuation_count":index + 1,"model_alias":"chat-model","partial_text":text,"provider_continuation":ProviderContinuation::OpenaiChat { reasoning_content: reasoning.into() }}).as_object().unwrap().clone(),
    )
    };
    let events = [
        checkpoint(0, "private one", "public "),
        checkpoint(1, "private two", "prefix"),
    ];
    let restored =
        super::durable_reasoning_continuation_state_from_events("chat", &events).unwrap();
    assert_eq!(restored.public_text, "public prefix");
    assert_eq!(restored.physical_continuations, 2);
    assert_eq!(restored.stalled_count, 0);
    let mut messages = Vec::new();
    super::append_reasoning_continuation_input(
        &mut messages,
        &restored.provider_continuations,
        restored.provider_continuation_chain_complete,
        &restored.summaries,
        &restored.public_text,
    )
    .unwrap();
    let assistants = messages
        .iter()
        .filter(|message| message.role == "assistant")
        .collect::<Vec<_>>();
    assert_eq!(assistants.len(), 2);
    assert_eq!(assistants[0].content, "");
    assert_eq!(assistants[1].content, "public prefix");
    assert!(assistants
        .iter()
        .all(|message| message.tool_calls.is_none()));
    assert!(!messages
        .iter()
        .filter(|message| message.role == "user")
        .any(|message| message.content.contains("private one")
            || message.content.contains("private two")));
    let repeated = [
        checkpoint(0, "same progress", ""),
        checkpoint(1, "same progress", ""),
        checkpoint(2, "same progress", ""),
    ];
    let stalled =
        super::durable_reasoning_continuation_state_from_events("chat", &repeated).unwrap();
    assert_eq!(
        stalled.stalled_count, 2,
        "opaque-only progress must not bypass the stalled-continuation fuse"
    );
}

#[test]
fn output_limit_checkpoint_restores_text_or_a_bounded_empty_boundary() {
    let checkpoint = |index: usize, text: &str| {
        Event::new(
        format!("length-{index}"), "Runtime".into(), "runtime_control".into(),
        "runtime/reasoning_continuation".into(),
        json!({"attempt_id":format!("length-attempt-{index}"),"continuation_count":index + 1,"model_alias":"chat-model","partial_text":text,"provider_boundary_kind":"output_limit"}).as_object().unwrap().clone(),
    )
    };
    let restored = super::durable_reasoning_continuation_state_from_events(
        "body",
        &[checkpoint(0, "saved "), checkpoint(1, "prefix")],
    )
    .unwrap();
    assert_eq!(restored.public_text, "saved prefix");
    assert_eq!(restored.physical_continuations, 2);
    let mut messages = Vec::new();
    super::append_reasoning_continuation_input(
        &mut messages,
        &[],
        false,
        &[],
        &restored.public_text,
    )
    .unwrap();
    assert_eq!(messages[0].role, "assistant");
    assert_eq!(messages[0].content, "saved prefix");
    let empty = super::durable_reasoning_continuation_state_from_events(
        "empty",
        &[checkpoint(0, ""), checkpoint(1, ""), checkpoint(2, "")],
    )
    .unwrap();
    assert_eq!(empty.stalled_count, 2);
    assert_eq!(empty.physical_continuations, 3);
    let mut invalid = checkpoint(0, "");
    invalid.payload.remove("provider_boundary_kind");
    assert!(
        super::durable_reasoning_continuation_state_from_events("invalid", &[invalid]).is_err(),
        "missing progress must have an explicit typed output-limit boundary"
    );
}

#[tokio::test]
async fn dropped_dialogue_lease_releases_gate_after_failed_or_cancelled_attempt() {
    let gate = Arc::new(DialogueThreadGate::default());
    gate.acquire("turn-a").await;
    let lease = DialogueThreadLease::new(Arc::clone(&gate), "turn-a");
    drop(lease);

    let acquired = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        gate.acquire("turn-b").await;
    })
    .await;
    assert!(
        acquired.is_ok(),
        "dropped attempt must not strand the Session dialogue gate"
    );
    assert!(gate.release("turn-b"));
}

#[tokio::test]
async fn retained_dialogue_lease_keeps_gate_for_context_maintenance_continuation() {
    let gate = Arc::new(DialogueThreadGate::default());
    gate.acquire("turn-a").await;
    let mut lease = DialogueThreadLease::new(Arc::clone(&gate), "turn-a");
    lease.retain_for_continuation();
    drop(lease);

    assert!(gate.owns("turn-a").await);
    assert!(gate.release("turn-a"));
}

#[tokio::test]
async fn interrupted_maintenance_handoff_releases_only_its_retained_lane() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("handoff.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let config = crate::config::OrchestratorConfig::default();
    let context_engine = Arc::new(
        ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config.clone())
            .with_session_store(Arc::clone(&store) as Arc<dyn crate::memory::SessionStore>),
    );
    let orchestrator = Orchestrator::new_test_with_context_engine(
        Arc::new(InMemoryEventBus::new()),
        Arc::clone(&store) as Arc<dyn EventStore>,
        None,
        Arc::clone(&store) as Arc<dyn crate::memory::ActionGroupStore>,
        Arc::new(NeverCalledClient),
        Arc::new(Registry::new()),
        config,
        context_engine,
        Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>)),
        None,
    )
    .unwrap();
    let gate = orchestrator.dialogue_thread_gate("session-handoff");
    gate.acquire("turn-a").await;
    let mut lease = DialogueThreadLease::new(Arc::clone(&gate), "turn-a");
    lease.retain_for_continuation();
    drop(lease);
    let interrupted = crate::memory::InterruptedDialogueTurn {
        reply_event_id: None,
        activation_id: Some("completed-maintenance".into()),
        root_turn_id: "turn-a".into(),
        thread_id: "thread-a".into(),
    };
    orchestrator.notify_dialogue_interruption("session-handoff", &interrupted);
    tokio::time::timeout(std::time::Duration::from_secs(1), gate.acquire("turn-b"))
        .await
        .expect("an interrupted handoff has no live future to release its retained lane");
    orchestrator.notify_dialogue_interruption("session-handoff", &interrupted);
    assert!(
        gate.owns("turn-b").await,
        "a stale notification cannot release the replacement lane"
    );
}

#[test]
fn retired_tool_outputs_are_removed_with_their_assistant_calls() {
    let call = |id: &str, name: &str| ToolCall {
        id: id.to_string(),
        r#type: "function".to_string(),
        function: FunctionCall {
            name: name.to_string(),
            arguments: "{}".to_string(),
        },
    };
    let output = |id: &str| {
        Event::new(
            id.to_string(),
            "System-Executor".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            Default::default(),
        )
    };
    let outputs = HashMap::from([
        (
            ("attempt-1".to_string(), "call-retired".to_string()),
            output("output-retired"),
        ),
        (
            ("attempt-1".to_string(), "call-active".to_string()),
            output("output-active"),
        ),
    ]);
    let retired = BTreeSet::from(["output-retired".to_string()]);

    let retained = retain_pending_continuation_calls(
        "attempt-1",
        vec![call("call-retired", "read"), call("call-active", "read")],
        &outputs,
        &retired,
        None,
    );

    assert_eq!(retained, vec![call("call-active", "read")]);
}

#[test]
fn committed_context_transactions_are_not_added_to_provider_continuation() {
    let call = ToolCall {
        id: "context-call".to_string(),
        r#type: "function".to_string(),
        function: FunctionCall {
            name: "context_tx".to_string(),
            arguments: r#"{"transaction":"(context-tx ...)"}"#.to_string(),
        },
    };
    let output = Event::new(
        "context-output".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::Map::from_iter([
            ("tool_name".to_string(), json!("context_tx")),
            ("text".to_string(), json!(r#"{"status":"committed"}"#)),
        ]),
    );
    let outputs = HashMap::from([(("attempt-1".to_string(), call.id.clone()), output)]);

    let native = ProviderContinuation::GeminiContent {
        function_calls: vec![],
        parts: vec![json!({"thoughtSignature":"opaque"})],
    };
    let mut outputs = outputs;
    let mut sibling = call.clone();
    sibling.id = "read-call".into();
    sibling.function.name = "read".into();
    outputs.insert(
        ("attempt-1".into(), sibling.id.clone()),
        Event::new(
            "read-output".into(),
            "System-Executor".into(),
            TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            Default::default(),
        ),
    );
    let select = |calls, retired: &[&str], envelope| {
        retain_pending_continuation_calls(
            "attempt-1",
            calls,
            &outputs,
            &retired.iter().map(|s| s.to_string()).collect(),
            envelope,
        )
    };
    assert!(select(vec![call.clone()], &[], Some(&native)).is_empty());
    for calls in [
        vec![call.clone(), sibling.clone()],
        vec![sibling.clone(), call.clone()],
    ] {
        assert_eq!(select(calls.clone(), &[], None), vec![sibling.clone()]);
        assert_eq!(select(calls.clone(), &[], Some(&native)), calls);
        assert!(select(calls.clone(), &["read-output"], Some(&native)).is_empty());
        assert_eq!(
            select(calls, &["context-output"], Some(&native)),
            vec![sibling.clone()]
        );
    }
}

#[test]
fn receipt_delta_cache_fences_scope_generation_and_retired_source_but_keeps_off_seed_bytes() {
    let scope = response_annotations::ExecutionScope {
        execution_id: "real-thread".into(),
        generation: 1,
    };
    let legacy = "sha256:legacy".to_string();
    let owner = json!({"agent_id":"a","context_id":"c","session_id":"s","root_turn_id":"r","initiating_principal_id":null});
    assert_eq!(
        receipt_cache_contract_digest(
            legacy.clone(),
            ResponseAnnotationProtocol::Off,
            &scope,
            &owner
        ),
        legacy
    );
    let enabled = receipt_cache_contract_digest(
        legacy.clone(),
        ResponseAnnotationProtocol::On,
        &scope,
        &owner,
    );
    assert_ne!(enabled, legacy);
    assert_eq!(
        enabled,
        receipt_cache_contract_digest(
            legacy.clone(),
            ResponseAnnotationProtocol::On,
            &scope,
            &owner
        )
    );
    assert_ne!(
        enabled,
        receipt_cache_contract_digest(
            legacy.clone(),
            ResponseAnnotationProtocol::On,
            &response_annotations::ExecutionScope {
                generation: 2,
                ..scope.clone()
            },
            &owner
        )
    );
    assert_ne!(
        enabled,
        receipt_cache_contract_digest(
            legacy.clone(),
            ResponseAnnotationProtocol::On,
            &response_annotations::ExecutionScope {
                execution_id: "foreign-thread".into(),
                ..scope.clone()
            },
            &owner
        )
    );
    for field in [
        "agent_id",
        "context_id",
        "session_id",
        "root_turn_id",
        "initiating_principal_id",
    ] {
        let mut changed = owner.clone();
        changed[field] = json!("new-real-owner-binding");
        assert_ne!(
            enabled,
            receipt_cache_contract_digest(
                legacy.clone(),
                ResponseAnnotationProtocol::On,
                &scope,
                &changed
            )
        );
        assert_eq!(
            legacy,
            receipt_cache_contract_digest(
                legacy.clone(),
                ResponseAnnotationProtocol::Off,
                &scope,
                &changed
            )
        );
    }
    let plain = PromptCacheStructuredDelta {
        source_sequence: 9,
        observation_id: "output".into(),
        source_observation_id: None,
        kind: PromptCacheDeltaKind::ToolOutput,
        covered_assistant_call_id: None,
        text: "old-delta".into(),
    };
    assert_eq!(
        serde_json::to_vec(&plain).unwrap(),
        br#"{"source_sequence":9,"observation_id":"output","text":"old-delta"}"#
    );
    let source = receipt_delta_test_observation("actual-source", 8);
    let output = receipt_delta_test_observation("output", 9);
    let seed = PromptCacheTransportSeed {
        version: PROMPT_CACHE_TRANSPORT_SEED_VERSION,
        contract_digest: enabled,
        context_message: Message {
            role: "user".into(),
            content: "old-context".into(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        context_observation_ids: BTreeSet::from([source.id.clone()]),
        initial_deltas: vec![PromptCacheStructuredDelta {
            source_observation_id: Some(source.id.clone()),
            ..plain
        }],
        session_contract_digest: None,
        root_turn_id: None,
        context_version: None,
        session_directory_fingerprint: None,
        observation_state_fingerprint: None,
        pressure_level: None,
        seed_max_observation_sequence: None,
    };
    assert!(receipt_cache_seed_sources_visible(
        &seed,
        &[source.clone(), output.clone()]
    ));
    assert!(!receipt_cache_seed_sources_visible(
        &seed,
        std::slice::from_ref(&output)
    ));
    assert!(seed.initial_deltas[0].text.contains("old-delta"));
    assert_eq!(output.preview, "KEEP_REAL_OUTPUT");
}

#[test]
fn receipt_delta_uses_same_canonical_source_receipt_and_absent_source_falls_back_without_rewriting_output(
) {
    let source_event = Event::new(
        "actual-source".into(),
        "Agent-Morphz".into(),
        TYPE_AGENT_CALL.into(),
        "chat/assistant_call".into(),
        json!({"attempt_id":"actual-activation","text":"stage"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let call = crate::llm::ToolCall {
        id: "actual-call-id".into(),
        r#type: "function".into(),
        function: crate::llm::FunctionCall {
            name: "read".into(),
            arguments: r#"{"path":"safe"}"#.into(),
        },
    };
    let output = receipt_delta_test_observation("actual-output", 9);
    let mut source = receipt_delta_test_observation("actual-source", 8);
    let receipt = response_annotations::AnnotationReceipt {
        protocol: ResponseAnnotationProtocol::On,
        source_event_id: Some(source.id.clone()),
        source_sequence: Some(8),
        scope: Some(response_annotations::ExecutionScope {
            execution_id: "real-thread".into(),
            generation: 1,
        }),
        activation_id: Some("actual-activation".into()),
        model_attempt_id: Some("actual-model".into()),
        state: response_annotations::ReceiptState::Accepted,
        accepted: vec![response_annotations::AcceptedFieldReceipt {
            kind: AnnotationKind::Intent,
            call_id: Some(call.id.clone()),
            observation_ref: None,
        }],
        diagnostic_count: Some(0),
        omitted_diagnostics: Some(0),
        truncated: false,
    };
    source.response_annotation_receipt = Some(receipt.clone());
    let mut known_refs = BTreeSet::new();
    let delta = prompt_cache_structured_delta(
        &source_event,
        &call,
        &output,
        Some(&source),
        ResponseAnnotationProtocol::On,
        &mut known_refs,
        false,
    )
    .unwrap();
    assert_eq!(
        delta.source_observation_id.as_deref(),
        Some("actual-source")
    );
    assert!(!delta.text.contains("response-annotation-receipt"));
    assert!(delta.text.contains("KEEP_REAL_OUTPUT"));
    let row = render_context_delta_observation(&source);
    let full = compose_segmented_context_message(
        "Context:",
        &format!("(context (protocol (version 2)) (evaluation-profile none) (inbox {row}) (observation-state) (mind) (session-directory) (kernel) (evaluation-environment) (evaluate))"),
        EvaluationContextOverlay::default(),
    ).unwrap();
    let (seed, tail) = delta_context_projection(&full).unwrap();
    assert!(model_visible_message_text(&full).contains(&receipt.expression().to_string()));
    assert!(!model_visible_message_text(&seed).contains("response-annotation-receipt"));
    let wire = structured_context_delta_message(&seed, &[delta], tail.as_ref()).unwrap();
    let text = model_visible_message_text(&wire);
    assert_eq!(text.matches(&receipt.expression().to_string()).count(), 1);
    assert!(text.contains(&format!(
        "(source (ref {}) (response-annotation-receipt ",
        source.reference
    )));
    let stored =
        prompt_cache_observation_delta(&source, &mut BTreeSet::new(), false, &Default::default())
            .unwrap();
    assert!(!stored.text.contains("response-annotation-receipt"));
    assert!(prompt_cache_structured_delta(
        &source_event,
        &call,
        &output,
        None,
        ResponseAnnotationProtocol::On,
        &mut BTreeSet::new(),
        false,
    )
    .is_none());
    let off = prompt_cache_structured_delta(
        &source_event,
        &call,
        &output,
        Some(&source),
        ResponseAnnotationProtocol::Off,
        &mut BTreeSet::new(),
        false,
    )
    .unwrap();
    let old_off = prompt_cache_structured_delta(
        &source_event,
        &call,
        &output,
        None,
        ResponseAnnotationProtocol::Off,
        &mut BTreeSet::new(),
        false,
    )
    .unwrap();
    assert_eq!(
        serde_json::to_vec(&off).unwrap(),
        serde_json::to_vec(&old_off).unwrap()
    );
    assert!(!off.text.contains("response-annotation-receipt"));
    assert!(off.text.contains("KEEP_REAL_OUTPUT"));
}

#[test]
fn late_warning_keeps_published_messages_and_binds_both_evaluations() {
    let entry = prompt_cache_turn_entry_delta(
        "root",
        "activation",
        1,
        vec![
            crate::sexpr::parse("(kernel (wake (cause user)) (context-pressure (level normal)))")
                .unwrap(),
        ],
    );
    let part = |s: &str, stable| ModelTextPart {
        text: s.to_owned(),
        cache_boundary_after: stable,
        cache_boundary_candidate_after: false,
    };
    let before = part("user quoting (context-pressure (level normal))", true);
    let annotation = part(
        "\n(current-response-annotations (execution current))",
        false,
    );
    let mut message = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![before.clone(), part(&entry.text, false), annotation.clone()],
            prompt_cache_key: Some("original".into()),
        },
    )
    .unwrap();
    message.name = Some(crate::llm::MODEL_DELTA_TAIL_NAME.into());
    let view = "(context (kernel (context-pressure (level warning) (estimated-tokens 210000))))";
    let (patched, logical) = bind_late_warning(&message, &entry, view).unwrap();
    let text = segmented_model_text(&patched).unwrap();
    assert_eq!(text.parts[0].text, before.text);
    assert_eq!(text.parts[2].text, annotation.text);
    assert_eq!(text.prompt_cache_key.as_deref(), Some("original"));
    assert_eq!(text.parts[1].text.trim(), logical);
    assert_eq!(logical.matches("(context-pressure ").count(), 1);
    assert!(logical.contains("(level warning)") && logical.contains("(wake (cause user))"));
    assert!(bind_late_warning(&message, &entry, &view.replace("warning", "critical")).is_none());
    message.name = Some(crate::llm::MODEL_APPEND_DELTA_NAME.into());
    assert!(bind_late_warning(&message, &entry, view).is_none());
}

#[test]
fn receipt_delta_measurement_is_an_adoption_gate_not_only_accounting() {
    let pressure = ContextPressure {
        level: "notice".into(),
        estimated_tokens: 900,
        token_source: "test".into(),
        token_accuracy: "exact".into(),
        token_scope: "full-work-prompt".into(),
        token_model: Some("m".into()),
        soft_limit: 1_000,
        hard_limit: 2_000,
        maintenance_reserve: 200,
        active_frames: 0,
        active_observations: 0,
    };
    let base = PromptTokenCount {
        tokens: 900,
        source: "counter".into(),
        model: "m".into(),
        accuracy: PromptTokenAccuracy::Exact,
        base_estimate_tokens: 900,
        calibration_key: Some(10),
        calibration_shape: Some(7),
    };
    assert!(receipt_delta_candidate_measurement(None, base.clone(), &pressure).is_none());
    let quiet = PromptTokenCount {
        tokens: 749,
        base_estimate_tokens: 749,
        ..base.clone()
    };
    // A small Delta crossing notice can keep the prefix. Warning and
    // critical remain strict even if Full is just one token below them.
    let with_tokens = |n| PromptTokenCount {
        tokens: n,
        base_estimate_tokens: n,
        ..base.clone()
    };
    assert!(
        receipt_delta_candidate_measurement(Some(&quiet), with_tokens(751), &pressure).is_some()
    );
    assert!(receipt_delta_candidate_measurement(
        Some(&with_tokens(999)),
        with_tokens(1_000),
        &pressure
    )
    .is_none());
    assert!(receipt_delta_candidate_measurement(
        Some(&with_tokens(1_799)),
        with_tokens(1_800),
        &pressure
    )
    .is_none());
    let replan = |n| delta_warning_measurement(Some(&base), Some(&with_tokens(n)), &pressure, None);
    assert!(replan(999).is_none());
    assert!(replan(1_000).is_some());
    assert!(replan(1_799).is_some());
    assert!(replan(1_800).is_none());
    let coordinated = ContextPressure {
        level: "warning".into(),
        ..pressure.clone()
    };
    use crate::context_economics::MaintenanceAssignment;
    let reassess = |n, assigned| {
        delta_warning_measurement(
            Some(&with_tokens(1_001)),
            Some(&with_tokens(n)),
            &coordinated,
            assigned,
        )
    };
    assert!(reassess(1_005, None).is_none());
    assert!(reassess(1_798, Some(MaintenanceAssignment::Headroom)).is_some());
    assert!(reassess(1_800, Some(MaintenanceAssignment::Headroom)).is_none());
    for assigned in [
        MaintenanceAssignment::Peer,
        MaintenanceAssignment::Owner,
        MaintenanceAssignment::Ineligible,
        MaintenanceAssignment::Critical,
    ] {
        assert!(reassess(1_798, Some(assigned)).is_none());
    }
    assert!(
        receipt_delta_candidate_measurement(Some(&base), with_tokens(1_005), &coordinated)
            .is_some()
    );
    assert!(
        receipt_delta_candidate_measurement(Some(&base), with_tokens(1_800), &coordinated)
            .is_none()
    );
    assert!(receipt_delta_candidate_measurement(
        Some(&with_tokens(1_800)),
        with_tokens(950),
        &coordinated
    )
    .is_none());
    let incomparable = PromptTokenCount {
        model: "other".into(),
        ..with_tokens(1_005)
    };
    assert!(delta_warning_measurement(Some(&base), Some(&incomparable), &pressure, None).is_none());
    let same_bucket = PromptTokenCount {
        tokens: 999,
        base_estimate_tokens: 999,
        calibration_key: Some(11),
        ..base.clone()
    };
    assert_eq!(
        receipt_delta_candidate_measurement(Some(&base), same_bucket, &pressure)
            .unwrap()
            .calibration_key,
        Some(11)
    );
    assert!(receipt_delta_candidate_measurement(
        Some(&base),
        PromptTokenCount {
            tokens: 1_000,
            ..base.clone()
        },
        &pressure
    )
    .is_none());
    assert!(receipt_delta_candidate_measurement(
        Some(&base),
        PromptTokenCount {
            tokens: 1_800,
            ..base.clone()
        },
        &pressure
    )
    .is_none());
    for candidate in [
        PromptTokenCount {
            model: "other".into(),
            ..base.clone()
        },
        PromptTokenCount {
            source: "other".into(),
            ..base.clone()
        },
        PromptTokenCount {
            calibration_shape: Some(8),
            ..base.clone()
        },
        PromptTokenCount {
            accuracy: PromptTokenAccuracy::HeuristicEstimate,
            ..base.clone()
        },
    ] {
        assert!(receipt_delta_candidate_measurement(Some(&base), candidate, &pressure).is_none());
    }
    let calibrated = PromptTokenCount {
        tokens: 900,
        base_estimate_tokens: 800,
        source: "counter+durable-usage-anchor".into(),
        accuracy: PromptTokenAccuracy::UsageCalibratedEstimate,
        ..base.clone()
    };
    let local = PromptTokenCount {
        tokens: 850,
        base_estimate_tokens: 850,
        source: "counter".into(),
        accuracy: PromptTokenAccuracy::LocalTokenizerEstimate,
        calibration_key: Some(12),
        ..base.clone()
    };
    let recounted = remeasure_full(Some(&calibrated), Some(local.clone())).unwrap();
    assert_eq!(recounted.tokens, 950);
    assert_eq!(
        remeasure_full(Some(&calibrated), Some(recounted.clone())),
        Some(recounted)
    );
    let changed_media = PromptTokenCount {
        calibration_shape: Some(99),
        ..local.clone()
    };
    assert_eq!(
        remeasure_full(Some(&calibrated), Some(changed_media.clone())),
        Some(changed_media)
    );
    assert!(remeasure_full(Some(&calibrated), None).is_none());
    let accepted =
        receipt_delta_candidate_measurement(Some(&calibrated), local, &pressure).unwrap();
    assert_eq!(accepted.tokens, 950);
    assert_eq!(
        accepted.accuracy,
        PromptTokenAccuracy::UsageCalibratedEstimate
    );
    assert_eq!(accepted.calibration_key, Some(12));
    let crosses_after_calibration = PromptTokenCount {
        tokens: 900,
        base_estimate_tokens: 900,
        source: "counter".into(),
        accuracy: PromptTokenAccuracy::LocalTokenizerEstimate,
        ..base
    };
    assert!(receipt_delta_candidate_measurement(
        Some(&calibrated),
        crosses_after_calibration,
        &pressure
    )
    .is_none());
}

#[test]
fn structured_delta_seed_checks_every_output_even_beyond_the_former_block_cutoff() {
    let mut batch = ToolContinuationEnvelope::default();
    for index in 0..300 {
        assert!(batch.fits_delta_seed());
        let output = format!("out-{index}");
        batch.delivered_output_ids.insert(output.clone());
        assert!(!batch.fits_delta_seed());
        batch.structured_deltas.push(PromptCacheStructuredDelta {
            source_sequence: index as u64,
            observation_id: output,
            source_observation_id: None,
            kind: PromptCacheDeltaKind::ToolOutput,
            covered_assistant_call_id: None,
            text: String::new(),
        });
    }
    assert!(batch.fits_delta_seed());
    let extra = batch.structured_deltas.pop().unwrap();
    assert!(!batch.fits_delta_seed());
    batch.delivered_output_ids.remove(&extra.observation_id);
    assert!(batch.fits_delta_seed());
    batch.structured_deltas[1] = batch.structured_deltas[0].clone();
    assert!(!batch.fits_delta_seed());
}

#[test]
fn prompt_cache_transport_seed_round_trip_is_one_user_message_with_structured_blocks() {
    let context = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![
                ModelTextPart {
                    text: "stable context".to_string(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: true,
                },
                ModelTextPart {
                    text: " dynamic tail".to_string(),
                    cache_boundary_after: false,
                    cache_boundary_candidate_after: false,
                },
            ],
            prompt_cache_key: Some("context-key".to_string()),
        },
    )
    .unwrap();
    let delta = PromptCacheStructuredDelta {
        source_observation_id: None,
        source_sequence: 9,
        observation_id: "output-9".to_string(),
        kind: PromptCacheDeltaKind::ToolOutput,
        covered_assistant_call_id: None,
        text: "(context-delta (protocol (version 1)) (inbox-append (observation (ref @e9))))"
            .to_string(),
    };

    let seed = prompt_cache_transport_seed(
        "sha256:contract".to_string(),
        &context,
        BTreeSet::from(["seed-output".to_string()]),
        vec![delta.clone()],
    );
    let restored =
        structured_context_delta_message(&seed.context_message, &seed.initial_deltas, None)
            .unwrap();
    let restored_parts = segmented_model_text(&restored).unwrap();

    assert_eq!(restored.role, "user");
    assert_eq!(restored_parts.parts.len(), 2);
    assert_eq!(
        restored_parts.parts[0].text,
        model_visible_message_text(&context),
    );
    let wire_delta = crate::sexpr::parse(restored_parts.parts[1].text.trim()).unwrap();
    let stored_delta = crate::sexpr::parse(&delta.text).unwrap();
    assert_eq!(
        wire_delta.get_path(&["inbox-append"]),
        stored_delta.get_path(&["inbox-append"])
    );
    assert!(wire_delta.get_path(&["encoding"]).is_some());
    assert_eq!(
        restored_parts.prompt_cache_key.as_deref(),
        Some("context-key")
    );
    assert_eq!(
        seed.context_observation_ids,
        BTreeSet::from(["seed-output".to_string()])
    );

    // A shorter retry may omit only superseded evaluations. Preserve the
    // seed, receipt order, newest state, and cache key on the wire.
    let entry = |seq| {
        prompt_cache_turn_entry_delta(
            "root",
            "activation",
            seq,
            vec![
                delta_list("kernel", vec![delta_pair("tick", delta_atom(seq))]),
                delta_list("evaluation-environment", vec![]),
                delta_list("evaluate", vec![]),
            ],
        )
    };
    let mut observation = delta.clone();
    observation.kind = PromptCacheDeltaKind::Observation;
    observation.text = observation.text.replace("@e9", "@e11");
    let history = [delta, entry(10), observation, entry(12)];
    // Responses must have the same append-only prefix both before and
    // after a second evaluation, even with a different receipt each time.
    let first =
        split_state_delta_message(&context, &history[..2], None, "session-a", None).unwrap();
    let next = split_state_delta_message(&context, &history, None, "session-a", None).unwrap();
    let first = segmented_model_text(&first).unwrap();
    let next = segmented_model_text(&next).unwrap();
    assert_eq!(first.parts[..2], next.parts[..2]);
    for part in next.parts.iter().skip(1) {
        let text = part.text.trim();
        if text.starts_with("(context-delta ") {
            let parsed = crate::sexpr::parse_all(text).unwrap();
            assert_eq!(parsed.len(), 1);
            assert_eq!(parsed[0].to_string(), text);
        }
    }
    assert_eq!(first.prompt_cache_key, next.prompt_cache_key);
    let other = split_state_delta_message(&context, &history, None, "session-b", None).unwrap();
    assert_ne!(
        next.prompt_cache_key,
        segmented_model_text(&other).unwrap().prompt_cache_key
    );
    assert_eq!(first.parts.len(), 3);
    assert_eq!(next.parts.len(), 4);
    assert!(!first.parts[2].cache_boundary_after);
    assert!(next.parts[2].cache_boundary_after);
    assert!(!next.parts[3].cache_boundary_after);
    assert_eq!(next.parts[3].text.trim(), history[3].text);
    assert!(!next.visible_text().contains("(tick 10)"));
    let compact = compact_delta_message(&context, &history, None)
        .unwrap()
        .unwrap();
    let parts = segmented_model_text(&compact).unwrap();
    assert_eq!(parts.prompt_cache_key, restored_parts.prompt_cache_key);
    assert_eq!(parts.parts.len(), 4);
    assert_eq!(parts.parts[..2], restored_parts.parts);
    assert!(parts.parts[2].text.contains("@e11"));
    assert_eq!(parts.parts[3].text.trim(), history[3].text);
    assert!(compact_delta_message(&context, &history[..2], None)
        .unwrap()
        .is_none());
    assert!(compact_delta_message(&context, &history[..3], None)
        .unwrap()
        .is_none());
}

#[test]
fn prompt_cache_transport_contract_digest_covers_every_wire_contract_dimension() {
    let system = Message {
        role: "system".to_string(),
        content: "system contract".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    };
    let tools = vec![ToolDefinition {
        name: "read".to_string(),
        description: "Read a file".to_string(),
        parameters: json!({"type": "object"}),
    }];
    let base =
        prompt_cache_transport_contract_digest("gpt-5.6-sol", "high", "execution", &system, &tools);
    let changed_system = Message {
        content: "changed system contract".to_string(),
        ..system.clone()
    };
    let changed_tools = vec![ToolDefinition {
        name: "write".to_string(),
        ..tools[0].clone()
    }];

    assert_ne!(
        base,
        prompt_cache_transport_contract_digest(
            "gpt-5.6-terra",
            "high",
            "execution",
            &system,
            &tools,
        )
    );
    assert_ne!(
        base,
        prompt_cache_transport_contract_digest(
            "gpt-5.6-sol",
            "medium",
            "execution",
            &system,
            &tools,
        )
    );
    assert_ne!(
        base,
        prompt_cache_transport_contract_digest("gpt-5.6-sol", "high", "dialogue", &system, &tools,)
    );
    assert_ne!(
        base,
        prompt_cache_transport_contract_digest(
            "gpt-5.6-sol",
            "high",
            "execution",
            &changed_system,
            &tools,
        )
    );
    assert_ne!(
        base,
        prompt_cache_transport_contract_digest(
            "gpt-5.6-sol",
            "high",
            "execution",
            &system,
            &changed_tools,
        )
    );
}

#[test]
fn custom_cache_contract_preserves_empty_and_fences_versions_compiler_and_private_scope() {
    use crate::context::*;
    use sha2::{Digest, Sha256};
    let system = Message {
        role: "system".into(),
        content: "unchanged system".into(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    };
    let baseline =
        super::prompt_cache_transport_contract_digest("m", "low", "execution", &system, &[]);
    assert_eq!(
        super::prompt_cache_transport_contract_digest_with_custom(
            "m",
            "low",
            "execution",
            &system,
            &[],
            None
        ),
        baseline
    );
    let mut manifest = ThreadCustomManifest {
        thread_id: "t".into(),
        agent_id: "a".into(),
        initiating_principal_id: Some("human-a".into()),
        manifest_hash: manifest_hash(&[]),
        compiler_hash: compiler_hash(),
        bound_at: Utc::now(),
        entries: vec![],
    };
    assert_eq!(
        super::prompt_cache_transport_contract_digest_with_custom(
            "m",
            "low",
            "execution",
            &system,
            &[],
            Some(&manifest)
        ),
        baseline
    );
    let command = PutCustomCommand {
        command_id: "c".into(),
        expected_revision: 0,
        key: CustomKey {
            agent_id: "a".into(),
            namespace: "example.profile".into(),
            principal_scope: Some("human-a".into()),
        },
        schema_tag: "profile/v1".into(),
        body_sexpr: "(profile name)".into(),
        authoring_state_sexpr: None,
        enabled: true,
    };
    let (canonical_sexpr, content_hash, _) = prepare_command(&command, "host").unwrap();
    manifest.entries.push(Custom {
        entry_id: stable_entry_id(&command.key),
        key: command.key,
        revision: 1,
        schema_tag: command.schema_tag,
        canonical_sexpr,
        canonical_authoring_state: None,
        canonical_format_version: CUSTOM_FORMAT_VERSION,
        content_hash,
        enabled: true,
        created_by: "host".into(),
        created_at: Utc::now(),
    });
    manifest.manifest_hash = manifest_hash(&manifest.entries);
    // Frozen pre-rename bindings preserve the original cache contract,
    // compiler rule and model-facing node, not merely equivalent meaning.
    let mut historical = manifest.clone();
    historical.compiler_hash = legacy_compiler_hash();
    historical.manifest_hash = legacy_manifest_hash(&historical.entries);
    let expected_legacy_payload = serde_json::to_vec(&json!({
        "base": baseline,
        "rom_manifest": historical.manifest_hash,
        "rom_compiler": historical.compiler_hash,
        "rom_versions": historical.entries.iter().map(|e| (&e.entry_id,e.revision,&e.content_hash)).collect::<Vec<_>>(),
    })).unwrap();
    assert_eq!(
        super::prompt_cache_transport_contract_digest_with_custom(
            "m",
            "low",
            "execution",
            &system,
            &[],
            Some(&historical)
        ),
        format!("sha256:{:x}", Sha256::digest(expected_legacy_payload)),
    );
    assert_eq!(
        historical.system_rule().unwrap(),
        crate::context::custom::LEGACY_ROM_SYSTEM_RULE
    );
    assert!(historical
        .context_custom()
        .unwrap()
        .unwrap()
        .to_string()
        .starts_with("(agent-rom "));
    assert!(manifest
        .context_custom()
        .unwrap()
        .unwrap()
        .to_string()
        .starts_with("(custom "));
    let with_rom = super::prompt_cache_transport_contract_digest_with_custom(
        "m",
        "low",
        "execution",
        &system,
        &[],
        Some(&manifest),
    );
    assert_ne!(with_rom, baseline);
    manifest.entries[0].canonical_authoring_state =
        Some("(editor (custom DO_NOT_INCLUDE_IN_CACHE_CONTRACT))".into());
    assert_eq!(manifest.manifest_hash, manifest_hash(&manifest.entries));
    assert_eq!(
        with_rom,
        super::prompt_cache_transport_contract_digest_with_custom(
            "m",
            "low",
            "execution",
            &system,
            &[],
            Some(&manifest),
        ),
        "Editor metadata does not change the execution contract for an exact bound version"
    );
    let old = manifest.clone();
    manifest.entries[0].revision = 2;
    manifest.manifest_hash = manifest_hash(&manifest.entries);
    assert_ne!(
        with_rom,
        super::prompt_cache_transport_contract_digest_with_custom(
            "m",
            "low",
            "execution",
            &system,
            &[],
            Some(&manifest)
        ),
        "Even unchanged bytes under a new exact version need a new transport fence"
    );
    manifest = old.clone();
    manifest.compiler_hash = "different-compiler".into();
    assert_ne!(
        with_rom,
        super::prompt_cache_transport_contract_digest_with_custom(
            "m",
            "low",
            "execution",
            &system,
            &[],
            Some(&manifest)
        )
    );
    manifest = old;
    manifest.entries[0].key.principal_scope = Some("human-b".into());
    manifest.manifest_hash = manifest_hash(&manifest.entries);
    assert_ne!(
        with_rom,
        super::prompt_cache_transport_contract_digest_with_custom(
            "m",
            "low",
            "execution",
            &system,
            &[],
            Some(&manifest)
        )
    );
}

#[test]
fn prompt_cache_transport_rebases_for_context_commit_but_not_delta_retirement() {
    let mut committed = Event::new(
        "context-output".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::Map::from_iter([
            ("tool_name".to_string(), json!("context_tx")),
            ("text".to_string(), json!(r#"{"status":"committed"}"#)),
        ]),
    );
    committed.sequence = Some(4);
    let mut retired = Event::new(
        "retired-output".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        Default::default(),
    );
    retired.sequence = Some(7);
    let events = vec![committed, retired];

    assert!(MindAdditions::default().verify(&events, &[]).is_none());
    let context = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![ModelTextPart {
                text: "(context (inbox (observation (ref @e1))))".to_string(),
                cache_boundary_after: true,
                cache_boundary_candidate_after: true,
            }],
            prompt_cache_key: Some("retire-test".to_string()),
        },
    )
    .unwrap();
    let seed = prompt_cache_transport_seed(
        "sha256:contract".to_string(),
        &context,
        BTreeSet::from(["seed-output".to_string()]),
        vec![PromptCacheStructuredDelta {
            source_observation_id: None,
            source_sequence: 7,
            observation_id: "retired-output".to_string(),
            kind: PromptCacheDeltaKind::ToolOutput,
            covered_assistant_call_id: Some("call-with-annotations-off".into()),
            text: "(context-delta (inbox-append (observation (ref @e7))))".to_string(),
        }],
    );
    let retire_delta = BTreeSet::from(["retired-output".to_string()]);
    assert!(!prompt_cache_seed_requires_rebase(&seed, &retire_delta));
    assert!(active_prompt_cache_seed_deltas(&seed, &retire_delta).is_empty());

    let retire_call = BTreeSet::from(["call-with-annotations-off".to_string()]);
    assert!(prompt_cache_seed_requires_rebase(&seed, &retire_call));
    assert!(!prompt_cache_seed_requires_rebase(
        &seed,
        &BTreeSet::from(["another-call".into()])
    ));

    let retire_seed = BTreeSet::from(["seed-output".to_string()]);
    assert!(prompt_cache_seed_requires_rebase(&seed, &retire_seed));
}

#[tokio::test]
async fn media_shape_fences_persisted_and_resident_usage_anchors() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("usage-anchor.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let config = crate::config::OrchestratorConfig::default();
    let context_engine = Arc::new(
        ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config.clone())
            .with_session_store(Arc::clone(&store) as Arc<dyn crate::memory::SessionStore>),
    );
    let orchestrator = Orchestrator::new_test_with_context_engine(
        Arc::new(InMemoryEventBus::new()),
        Arc::clone(&store) as Arc<dyn EventStore>,
        None,
        Arc::clone(&store) as Arc<dyn crate::memory::ActionGroupStore>,
        Arc::new(NeverCalledClient),
        Arc::new(Registry::new()),
        config,
        context_engine,
        Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>)),
        None,
    )
    .unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "a".into(),
                title: "Media Agent".into(),
                root_context_id: "c".into(),
            },
            NewCognitiveContext {
                id: "c".into(),
                agent_id: "a".into(),
                title: "Media Context".into(),
            },
            NewSession {
                id: "s".into(),
                agent_id: "a".into(),
                context_id: "c".into(),
                parent_session_id: None,
                title: "Media Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let page = json!({"through":42,"proof":vec![8u8;16]});
    let payload = json!({"context_id":"c","session_id":"s","model":"m","counter_source":"provider","calibration_shape":123,
        "history_page": page,
        "attempt_id":"clip","local_base_estimate_tokens":500,"predicted_input_tokens":518,"usage":{"input_tokens":530}});
    store
        .append(Event::new(
            "u".into(),
            "client".into(),
            "runtime_control".into(),
            "runtime/model_usage".into(),
            payload.as_object().unwrap().clone(),
        ))
        .await
        .unwrap();
    let mut missing = payload.clone();
    missing["usage"]["input_tokens"] = json!(0);
    missing["attempt_id"] = json!("missing");
    store
        .append(Event::new(
            "u-empty".into(),
            "client".into(),
            "runtime_control".into(),
            "runtime/model_usage".into(),
            missing.as_object().unwrap().clone(),
        ))
        .await
        .unwrap();
    for shape in [Some(456), Some(123), None, Some(456), Some(123)] {
        let anchor = orchestrator
            .restore_prompt_usage_anchor("c", "s", "m", "provider", shape)
            .await
            .unwrap();
        assert_eq!(anchor.is_some(), shape == Some(123));
        if let Some(anchor) = anchor {
            assert_eq!(anchor.actual_input_tokens, 530);
            assert_eq!(anchor.prediction_shortfall, 12);
            assert_eq!(json!(anchor.history_page), page);
        }
    }
    let mut empty = ModelReasoningSummaryAccumulator::default();
    empty.usage.input_tokens = Some(0);
    orchestrator
        .remember_prompt_usage_anchor(
            "c",
            "s",
            "no-usage",
            Some(&PromptTokenCount {
                source: "provider".into(),
                model: "m".into(),
                tokens: 518,
                base_estimate_tokens: 500,
                accuracy: PromptTokenAccuracy::HeuristicEstimate,
                calibration_shape: Some(123),
                calibration_key: None,
            }),
            &Arc::new(Mutex::new(empty)),
        )
        .await;
    let retained = orchestrator
        .restore_prompt_usage_anchor("c", "s", "m", "provider", Some(123))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(retained.actual_input_tokens, 530);
    assert_eq!(orchestrator.prompt_usage_anchors.len(), 1);

    // A text request in a peer thread cannot erase an immediately
    // preceding image measurement. Never transfer calibration between shapes.
    for (shape, input, preceding) in [(456, 640, 123), (123, 540, 456), (789, 820, 123)] {
        let mut usage = ModelReasoningSummaryAccumulator::default();
        usage.usage.input_tokens = Some(input);
        orchestrator
            .remember_prompt_usage_anchor(
                "c",
                "s",
                "alternate",
                Some(&PromptTokenCount {
                    source: "provider".into(),
                    model: "m".into(),
                    tokens: 520,
                    base_estimate_tokens: 500,
                    accuracy: PromptTokenAccuracy::HeuristicEstimate,
                    calibration_shape: Some(shape),
                    calibration_key: None,
                }),
                &Arc::new(Mutex::new(usage)),
            )
            .await;
        let anchor = orchestrator
            .restore_prompt_usage_anchor("c", "s", "m", "provider", Some(preceding))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(anchor.calibration_shape, Some(preceding));
        assert!(orchestrator
            .restore_prompt_usage_anchor("c", "s", "m", "provider", None)
            .await
            .unwrap()
            .is_none());
    }
    let same = orchestrator
        .restore_prompt_usage_anchor("c", "s", "m", "provider", Some(123))
        .await
        .unwrap()
        .unwrap();
    assert_eq!((same.actual_input_tokens, same.growth), (540, 10));
    assert!(orchestrator
        .restore_prompt_usage_anchor("c", "s", "m", "provider", Some(456))
        .await
        .unwrap()
        .is_none());
    assert_eq!(orchestrator.prompt_usage_anchors.len(), 1);

    let view = orchestrator
        .context_engine
        .build_context_encoding("c", "s", &HashSet::new())
        .await
        .unwrap();
    let weights = |len| {
        let text = |role: &str| Message {
            role: role.into(),
            content: "hello".into(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        };
        let marker = crate::llm::attachment_message(vec![crate::llm::ModelAttachment {
            media_type: "audio/wav".into(),
            name: "clip.wav".into(),
            data_base64: "A".repeat(len),
        }])
        .unwrap();
        let result = attribute_prompt_components(
            &view,
            &[text("system"), text("user"), text("tool"), marker],
            &[],
            1200,
        );
        assert_eq!(
            result
                .components
                .iter()
                .map(|c| c.estimated_tokens)
                .sum::<usize>(),
            1200
        );
        result
            .components
            .iter()
            .find(|c| c.kind == "tool_transcript")
            .unwrap()
            .weight_units
    };
    assert_eq!(weights(4096), weights(512_000));
    assert!(weights(4096) < 512);
}

#[test]
fn durable_usage_anchor_applies_signed_local_prompt_delta() {
    assert_eq!(apply_prompt_estimate_delta(1_000, 1_150, 900), 1_250);
    assert_eq!(apply_prompt_estimate_delta(1_000, 700, 900), 800);
    assert_eq!(apply_prompt_estimate_delta(100, 0, 500), 0);
}

#[test]
fn shared_activation_recovery_respects_live_worker_leases() {
    let now = chrono::Utc::now();
    let activation = |status, lease_expires_at| ThreadActivationRecord {
        id: "activation".to_string(),
        revision: 1,
        generation: 0,
        agent_id: "agent".to_string(),
        context_id: "context".to_string(),
        session_id: "session".to_string(),
        initiating_principal_id: None,
        trigger_event_id: "trigger".to_string(),
        trigger_sequence: 1,
        trigger_kind: "chat/user_message".to_string(),
        parent_activation_id: None,
        root_turn_id: "root".to_string(),
        model_alias: None,
        reasoning_effort: None,
        context_snapshot_version: None,
        status,
        claimed_by: Some("runtime:999".to_string()),
        lease_expires_at,
        dialogue_lane_released_at: None,
        created_at: now,
        updated_at: now,
    };
    let queued = activation(ThreadActivationStatus::Queued, None);
    let live = activation(
        ThreadActivationStatus::Running,
        Some(now + chrono::Duration::seconds(30)),
    );
    let expired = activation(
        ThreadActivationStatus::Running,
        Some(now - chrono::Duration::seconds(1)),
    );
    assert!(!recovery_owns_activation(
        WorkerCoordinationMode::SharedLeases,
        &queued,
        now
    ));
    assert!(!recovery_owns_activation(
        WorkerCoordinationMode::SharedLeases,
        &live,
        now
    ));
    assert!(recovery_owns_activation(
        WorkerCoordinationMode::SharedLeases,
        &expired,
        now
    ));
    assert!(recovery_owns_activation(
        WorkerCoordinationMode::ExclusiveProcess,
        &queued,
        now
    ));

    let stale_same_host = ThreadActivationRecord {
        claimed_by: Some(format!("runtime:{}:stale-instance", std::process::id())),
        ..live.clone()
    };
    assert!(
        !recovery_owns_activation(
            WorkerCoordinationMode::SharedHostLeases,
            &stale_same_host,
            now
        ),
        "another Runtime instance under the same PID may still be alive"
    );
    assert!(!recovery_owns_activation(
        WorkerCoordinationMode::SharedLeases,
        &stale_same_host,
        now
    ));

    let current_same_host = ThreadActivationRecord {
        claimed_by: Some(new_runtime_claimant_id()),
        ..live
    };
    assert!(!recovery_owns_activation(
        WorkerCoordinationMode::SharedHostLeases,
        &current_same_host,
        now
    ));
}

#[test]
fn runtime_claimants_are_unique_inside_one_process() {
    let first = new_runtime_claimant_id();
    let second = new_runtime_claimant_id();
    assert_ne!(first, second);
    assert!(first.starts_with(&format!("runtime:{}:", std::process::id())));
    assert!(second.starts_with(&format!("runtime:{}:", std::process::id())));
}

#[test]
fn evaluation_outcome_publications_keep_success_and_later_failure_distinct() {
    for kind in ["reply", "no_reply", "thread_result"] {
        let make = |text: &str| {
            let payload = serde_json::Map::from_iter([
                ("session_id".into(), json!("same-session")),
                ("attempt_id".into(), json!("same-attempt")),
                ("text".into(), json!(text)),
            ]);
            Event::new(
                super::new_publication_event_id(kind).unwrap(),
                "Agent-Morphz".into(),
                crate::event::TYPE_AGENT_CALL.into(),
                "runtime/outcome_fixture".into(),
                payload,
            )
        };
        let original = make("committed result");
        let later_notice = make("post-commit dispatch failed");
        assert_ne!(
            original.id, later_notice.id,
            "a later failure must not masquerade as replay of the successful Event"
        );
        assert!(original.id.starts_with(&format!("{kind}_")));
        assert!(original.id.len() <= 64);
    }
}

#[tokio::test]
async fn provider_recovery_publications_keep_identical_probe_metadata_distinct() {
    use base64::Engine as _;

    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("provider-publications.db");
    let store = Arc::new(SqliteStore::new(path.to_str().unwrap()).await.unwrap());
    let bus = Arc::new(InMemoryEventBus::new());
    let sink = Arc::clone(&store);
    bus.subscribe_durable(
        "runtime/resource_available".into(),
        Arc::new(move |event| {
            let sink = Arc::clone(&sink);
            Box::pin(async move { sink.append(event).await.map(|_| ()) })
        }),
    );
    let barrier = Arc::new(Barrier::new(65));
    let mut publishers = Vec::new();
    for _ in 0..64 {
        let bus = Arc::clone(&bus);
        let barrier = Arc::clone(&barrier);
        publishers.push(tokio::spawn(async move {
            barrier.wait().await;
            super::publish_provider_probe_available(
                &bus,
                "model-route:shared",
                0,
                None,
                "health_probe_succeeded",
                vec!["context-a".into(), "context-b".into()],
            )
            .await;
        }));
    }
    barrier.wait().await;
    for publisher in publishers {
        publisher.await.unwrap();
    }
    let events = store
        .query(QueryFilter {
            topic: Some("runtime/resource_available".into()),
            latest_k: Some(128),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        events.len(),
        128,
        "every Context gets every distinct publication"
    );
    let mut counters = HashSet::new();
    for event in &events {
        assert!(event.id.len() <= 64);
        let suffix = event.id.strip_prefix("provider_recovery_probe_").unwrap();
        let identity = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(suffix)
            .unwrap();
        assert_eq!(
            identity.len(),
            24,
            "probe metadata and clock ticks are not a publication identity"
        );
        assert!(
            counters.insert(identity[16..].to_vec()),
            "the process counter is unique even if clock/entropy repeat"
        );
        assert_eq!(event.payload["resource"], "model-route:shared");
        assert_eq!(event.payload["generation"], 0);
        assert_eq!(event.payload["replaced_probe_id"], serde_json::Value::Null);
        assert_eq!(event.payload["recovery_phase"], "closed");
    }
    for context in ["context-a", "context-b"] {
        assert_eq!(
            events
                .iter()
                .filter(|event| event.payload["context_id"] == context)
                .count(),
            64
        );
    }
    drop(bus);
    drop(store);
    let restarted = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    for event in &events {
        restarted.append(event.clone()).await.unwrap();
    }
    assert_eq!(
        restarted
            .query(QueryFilter {
                topic: Some("runtime/resource_available".into()),
                latest_k: Some(128),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        128
    );
}

#[test]
fn runtime_publication_prefixes_fit_the_current_identity_budget() {
    for prefix in [
        "reply",
        "no_reply",
        "thread_result",
        "provider_recovery_probe",
        "model_attempt_state",
        "model_stream",
        "model_request_snapshot",
        "delegation_recovery_failed",
        "delegation_failed",
        "delegation_start",
        "delegation_result",
        "session_restored",
        "safety_refusal_recovery",
        "reasoning_continuation",
        "reasoning_exhausted",
        "response_protocol_fused",
        "thread_waiting",
        "progress",
        "runtime_error",
    ] {
        assert!(
            super::new_publication_event_id(prefix).unwrap().len() <= 64,
            "{prefix}"
        );
    }
}

#[tokio::test]
async fn evaluation_outcomes_in_one_clock_tick_persist_independently_and_replay_once() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("same-clock-outcomes.db");
    let store = Arc::new(SqliteStore::new(path.to_str().unwrap()).await.unwrap());
    let timestamp = chrono::DateTime::from_timestamp(1_793_405_220, 890_411_000).unwrap();
    let barrier = Arc::new(Barrier::new(97));
    let mut publishers = Vec::new();
    for kind in ["reply", "no_reply", "thread_result"] {
        for index in 0..32 {
            let store = Arc::clone(&store);
            let barrier = Arc::clone(&barrier);
            publishers.push(tokio::spawn(async move {
                // Two publications per Evaluation exercise a later notice
                // as well as independently completed concurrent work.
                let session = format!("session-{}", index / 2);
                let attempt = format!("attempt-{}", index / 2);
                let mut event = Event::new(
                    super::new_publication_event_id(kind).unwrap(),
                    "Agent-Morphz".into(),
                    crate::event::TYPE_AGENT_CALL.into(),
                    "runtime/same_clock_outcome_fixture".into(),
                    json!({"session_id":session,"attempt_id":attempt,"text":format!("{kind}-{index}")})
                        .as_object()
                        .unwrap()
                        .clone(),
                );
                event.timestamp = timestamp;
                barrier.wait().await;
                store.append(event.clone()).await.unwrap();
                event
            }));
        }
    }
    barrier.wait().await;
    let mut events = Vec::new();
    for publisher in publishers {
        events.push(publisher.await.unwrap());
    }
    drop(store);
    let restarted = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    for event in &events {
        restarted.append(event.clone()).await.unwrap();
    }
    let persisted = restarted
        .query(QueryFilter {
            topic: Some("runtime/same_clock_outcome_fixture".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        persisted.len(),
        96,
        "independent publications survive; replay adds no duplicates"
    );
    assert!(persisted.iter().all(|event| event.timestamp == timestamp));
    assert_eq!(
        persisted
            .iter()
            .map(|event| &event.id)
            .collect::<HashSet<_>>(),
        events.iter().map(|event| &event.id).collect::<HashSet<_>>()
    );
}

#[test]
fn terminal_outcome_does_not_revoke_its_own_post_commit_handoff() {
    let now = chrono::Utc::now();
    let owner = "runtime:current";
    let activation = |status| ThreadActivationRecord {
        id: "activation-handoff".to_string(),
        revision: 2,
        generation: 0,
        agent_id: "agent-handoff".to_string(),
        context_id: "context-handoff".to_string(),
        session_id: "session-handoff".to_string(),
        initiating_principal_id: None,
        trigger_event_id: "trigger-handoff".to_string(),
        trigger_sequence: 1,
        trigger_kind: "chat/user_message".to_string(),
        parent_activation_id: None,
        root_turn_id: "root-handoff".to_string(),
        model_alias: None,
        reasoning_effort: None,
        context_snapshot_version: None,
        status,
        claimed_by: None,
        lease_expires_at: None,
        dialogue_lane_released_at: None,
        created_at: now,
        updated_at: now,
    };

    assert_eq!(
        durable_activation_revocation_reason_for_record(
            &activation(ThreadActivationStatus::Succeeded),
            owner,
        ),
        None,
        "a successful outcome still has to dispatch its persisted Event and arm delivery"
    );
    assert_eq!(
        durable_activation_revocation_reason_for_record(
            &activation(ThreadActivationStatus::Failed),
            owner,
        ),
        None,
        "a failed outcome still has to dispatch its durable failure reply"
    );
    assert!(durable_activation_revocation_reason_for_record(
        &activation(ThreadActivationStatus::Cancelled),
        owner,
    )
    .is_some());
}

#[tokio::test]
async fn activation_owner_observes_a_peer_runtime_durable_cancellation() {
    let tmp = TempDir::new().unwrap();
    let store = SqliteStore::new(tmp.path().join("activation-cancel.db").to_str().unwrap())
        .await
        .unwrap();
    let owner = new_runtime_claimant_id();
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-cancel".to_string(),
                title: "Cancel Agent".to_string(),
                root_context_id: "context-cancel".to_string(),
            },
            NewCognitiveContext {
                id: "context-cancel".to_string(),
                agent_id: "agent-cancel".to_string(),
                title: "Cancel Context".to_string(),
            },
            NewSession {
                id: "session-cancel".to_string(),
                agent_id: "agent-cancel".to_string(),
                context_id: "context-cancel".to_string(),
                parent_session_id: None,
                title: "Cancel Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let trigger = Event::new(
        "trigger-cancel".to_string(),
        "test".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!("context-cancel")),
            ("session_id".to_string(), json!("session-cancel")),
        ]),
    );
    store.append(trigger.clone()).await.unwrap();
    let trigger_sequence = store
        .query(QueryFilter {
            event_id: Some(trigger.id.clone()),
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
            id: "thread-cancel".to_string(),
            agent_id: "agent-cancel".to_string(),
            context_id: "context-cancel".to_string(),
            session_id: "session-cancel".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-cancel".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let queued = store
        .ensure_thread_activation(NewThreadActivation {
            id: "activation-cancel".to_string(),
            agent_id: "agent-cancel".to_string(),
            context_id: "context-cancel".to_string(),
            session_id: "session-cancel".to_string(),
            initiating_principal_id: None,
            trigger_event_id: trigger.id,
            trigger_sequence,
            trigger_kind: trigger.topic,
            parent_activation_id: None,
            root_turn_id: "root-cancel".to_string(),
        })
        .await
        .unwrap();
    let running = match store
        .update_thread_activation(
            &queued.id,
            queued.revision,
            ThreadActivationStatus::Running,
            Some(&owner),
            Some(chrono::Utc::now() + chrono::Duration::seconds(30)),
            None,
        )
        .await
        .unwrap()
    {
        crate::memory::ThreadActivationMutation::Updated(record) => record,
        other => panic!("unexpected running mutation: {other:?}"),
    };
    assert_eq!(
        durable_activation_revocation_reason(&store, &running.id, &owner)
            .await
            .unwrap(),
        None
    );

    let cancelled = match store
        .update_thread_activation(
            &running.id,
            running.revision,
            ThreadActivationStatus::Cancelled,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    {
        crate::memory::ThreadActivationMutation::Updated(record) => record,
        other => panic!("unexpected cancellation mutation: {other:?}"),
    };
    let reason = durable_activation_revocation_reason(&store, &cancelled.id, &owner)
        .await
        .unwrap()
        .unwrap();
    assert!(reason.contains("cancelled"));
}

#[tokio::test]
async fn durable_event_writer_groups_concurrent_publishers_and_reports_capacity() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("writer.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let metrics = Arc::new(DurableEventWriterMetrics::default());
    let writer = DurableEventWriter::spawn(
        Arc::clone(&store) as Arc<dyn EventStore>,
        &EventWriterConfig {
            queue_capacity: 32,
            max_batch_size: 32,
            flush_interval_ms: 100,
        },
        Arc::clone(&metrics),
    );
    let barrier = Arc::new(Barrier::new(13));
    let mut publishers = Vec::new();
    for index in 0..12 {
        let writer = writer.clone();
        let barrier = Arc::clone(&barrier);
        publishers.push(tokio::spawn(async move {
            barrier.wait().await;
            writer
                .append(EventAppend {
                    event: Event::new(
                        format!("writer-{index}"),
                        "fixture".to_string(),
                        "fixture".to_string(),
                        "runtime/writer_fixture".to_string(),
                        serde_json::Map::new(),
                    ),
                })
                .await
                .unwrap();
        }));
    }
    barrier.wait().await;
    for publisher in publishers {
        publisher.await.unwrap();
    }
    let snapshot = metrics.snapshot();
    assert_eq!(snapshot.queue_depth, 0);
    assert_eq!(snapshot.committed_events, 12);
    assert!(snapshot.committed_batches < 12);
    assert!(snapshot.largest_batch > 1);
    assert_eq!(
        store
            .query(QueryFilter {
                topic: Some("runtime/writer_fixture".to_string()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        12
    );
}

#[tokio::test]
async fn durable_event_writer_retries_storage_contention_without_failing_publishers() {
    let store = Arc::new(ContendedEventStore {
        remaining_contention_failures: AtomicUsize::new(3),
        ..Default::default()
    });
    let metrics = Arc::new(DurableEventWriterMetrics::default());
    let writer = DurableEventWriter::spawn(
        Arc::clone(&store) as Arc<dyn EventStore>,
        &EventWriterConfig {
            queue_capacity: 4,
            max_batch_size: 4,
            flush_interval_ms: 1,
        },
        Arc::clone(&metrics),
    );
    writer
        .append(EventAppend {
            event: Event::new(
                "writer-contention-retry".to_string(),
                "fixture".to_string(),
                "fixture".to_string(),
                "runtime/writer_fixture".to_string(),
                serde_json::Map::new(),
            ),
        })
        .await
        .unwrap();

    let snapshot = metrics.snapshot();
    assert_eq!(snapshot.queue_depth, 0);
    assert_eq!(snapshot.committed_events, 1);
    assert_eq!(snapshot.failed_batches, 0);
    assert_eq!(snapshot.contention_retries, 3);
    assert_eq!(store.committed.lock().await.len(), 1);
}

#[test]
fn model_completion_persistence_errors_are_not_provider_failures() {
    let error = ModelCompletionError::persistence(
        std::io::Error::other("error returned from database: (code: 5) database is locked").into(),
    );
    assert!(error.is_runtime_failure());
    assert_eq!(error.origin, ModelCompletionErrorOrigin::RuntimePersistence);
}

#[tokio::test]
async fn public_output_snapshot_preserves_only_public_text_and_exact_route() {
    let bus = Arc::new(InMemoryEventBus::new());
    let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
    let capture = Arc::clone(&captured);
    bus.subscribe_durable(
        "runtime/model_public_output".to_string(),
        Arc::new(move |event| {
            let capture = Arc::clone(&capture);
            Box::pin(async move {
                capture.lock().unwrap().push(event);
                Ok(())
            })
        }),
    );
    let evaluations = Arc::new(std::sync::Mutex::new(Vec::new()));
    let evaluation_capture = Arc::clone(&evaluations);
    bus.subscribe_durable(
        "runtime/model_evaluation_output".to_string(),
        Arc::new(move |event| {
            let capture = Arc::clone(&evaluation_capture);
            Box::pin(async move {
                capture.lock().unwrap().push(event);
                Ok(())
            })
        }),
    );
    let first_visible = Utc::now();
    let accumulator = Arc::new(Mutex::new(ModelReasoningSummaryAccumulator {
        text: "reasoning summary is not public output".to_string(),
        public_text: "半段公开回复".to_string(),
        public_text_started_at: Some(first_visible),
        complete: true,
        ..Default::default()
    }));
    let route = vec![
        ("activation_id".to_string(), json!("activation-1")),
        ("root_turn_id".to_string(), json!("root-1")),
        ("thread_id".to_string(), json!("thread-1")),
    ];
    let internal_route = vec![("model_output_visibility".to_string(), json!("internal"))];
    let internal_accumulator = Arc::new(Mutex::new(ModelReasoningSummaryAccumulator {
        text: "hidden reasoning must not become a result".to_string(),
        public_text: "typed result candidate".to_string(),
        public_text_started_at: Some(first_visible),
        complete: true,
        ..Default::default()
    }));
    persist_model_public_output(
        &bus,
        (None, ""),
        ("context-1", "session-1"),
        "internal-attempt",
        &internal_route,
        &internal_accumulator,
        false,
    )
    .await
    .unwrap();
    assert!(
        captured.lock().unwrap().is_empty(),
        "infer values are not ordinary assistant replies"
    );
    assert!(
        internal_accumulator
            .lock()
            .await
            .public_text_persist_started
    );
    {
        let events = evaluations.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].payload["text"], "typed result candidate");
        assert_eq!(events[0].id, "model_evaluation_output_internal-attempt");
        assert!(!crate::event::is_context_observation(&events[0]));
    }
    for _ in 0..2 {
        persist_model_public_output(
            &bus,
            (None, ""),
            ("context-1", "session-1"),
            "attempt-1",
            &route,
            &accumulator,
            true,
        )
        .await
        .unwrap();
    }
    let events = captured.lock().unwrap();
    assert_eq!(events.len(), 1);
    let event = &events[0];
    assert_eq!(event.id, "model_public_output_attempt-1");
    assert_eq!(event.payload["text"], "半段公开回复");
    assert_eq!(event.payload["first_visible_at"], json!(first_visible));
    assert_eq!(event.payload["context_id"], "context-1");
    assert_eq!(event.payload["session_id"], "session-1");
    assert_eq!(event.payload["attempt_id"], "attempt-1");
    assert_eq!(event.payload["complete"], false);
    assert_eq!(event.payload["truncated"], false);
    for (key, value) in route {
        assert_eq!(event.payload[&key], value);
    }
    assert_eq!(event.payload.len(), 10);
    assert!(!crate::event::is_context_observation(event));
}

#[tokio::test]
async fn public_output_snapshot_is_bounded_utf8_and_retryable_after_store_error() {
    let bus = Arc::new(InMemoryEventBus::new());
    let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
    let capture = Arc::clone(&captured);
    bus.subscribe_durable(
        "runtime/model_public_output".to_string(),
        Arc::new(move |event| {
            let capture = Arc::clone(&capture);
            Box::pin(async move {
                let mut events = capture.lock().unwrap();
                events.push(event);
                if events.len() == 1 {
                    Err("synthetic store failure".into())
                } else {
                    Ok(())
                }
            })
        }),
    );
    let accumulator = Arc::new(Mutex::new(ModelReasoningSummaryAccumulator::default()));
    persist_model_public_output(&bus, (None, ""), ("c", "s"), "a", &[], &accumulator, false)
        .await
        .unwrap();
    assert!(captured.lock().unwrap().is_empty());
    {
        let mut value = accumulator.lock().await;
        value.public_text = "字".repeat(100_000);
        value.public_text_started_at = Some(Utc::now());
    }
    assert!(persist_model_public_output(
        &bus,
        (None, ""),
        ("c", "s"),
        "a",
        &[],
        &accumulator,
        false
    )
    .await
    .is_err());
    assert!(!accumulator.lock().await.public_text_persist_started);
    persist_model_public_output(&bus, (None, ""), ("c", "s"), "a", &[], &accumulator, false)
        .await
        .unwrap();
    let events = captured.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].id, events[1].id);
    assert_eq!(events[1].payload["text"].as_str().unwrap().len(), 262_143);
    assert_eq!(events[1].payload["truncated"], true);
    assert_eq!(events[1].payload["complete"], false);
    assert_eq!(events[0].payload, events[1].payload);
}

#[tokio::test]
async fn partial_reasoning_summary_is_persisted_once_with_stable_attempt_identity() {
    let bus = Arc::new(InMemoryEventBus::new());
    let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
    let durable_capture = Arc::clone(&captured);
    bus.subscribe_durable(
        "runtime/model_reasoning_summary".to_string(),
        Arc::new(move |event| {
            let capture = Arc::clone(&durable_capture);
            Box::pin(async move {
                capture.lock().unwrap().push(event);
                Ok(())
            })
        }),
    );
    let accumulator = Arc::new(Mutex::new(ModelReasoningSummaryAccumulator {
        text: "partial provider summary".to_string(),
        complete: true,
        persist_started: false,
        ..Default::default()
    }));
    let route = vec![
        ("activation_id".to_string(), json!("activation-1")),
        ("thread_kind".to_string(), json!("dialogue_turn")),
    ];

    for _ in 0..2 {
        persist_model_reasoning_summary(
            &bus,
            "context-1",
            "session-1",
            "attempt-1",
            &route,
            &accumulator,
            true,
        )
        .await
        .unwrap();
    }

    let events = captured.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].id, "model_reasoning_summary_attempt-1");
    assert_eq!(events[0].payload["text"], "partial provider summary");
    assert_eq!(events[0].payload["complete"], false);
    assert_eq!(events[0].payload["activation_id"], "activation-1");
    assert_eq!(events[0].payload["thread_kind"], "dialogue_turn");
}

#[tokio::test]
async fn model_usage_is_persisted_without_reasoning_or_public_reply() {
    let bus = Arc::new(InMemoryEventBus::new());
    let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
    let durable_capture = Arc::clone(&captured);
    bus.subscribe_durable(
        "runtime/model_usage".to_string(),
        Arc::new(move |event| {
            let capture = Arc::clone(&durable_capture);
            Box::pin(async move {
                capture.lock().unwrap().push(event);
                Ok(())
            })
        }),
    );
    let page = json!({"through":42,"proof":vec![8u8;16]});
    let accumulator = Arc::new(Mutex::new(ModelReasoningSummaryAccumulator {
        history_page: Some(serde_json::from_value(page.clone()).unwrap()),
        usage: ModelUsage {
            input_tokens: Some(1_000),
            cached_input_tokens: Some(800),
            uncached_input_tokens: Some(200),
            output_tokens: Some(40),
            reasoning_tokens: Some(30),
            total_tokens: Some(1_040),
            raw: vec![json!({"input_tokens": 1000, "output_tokens": 40})],
            ..Default::default()
        },
        ..Default::default()
    }));
    let measurement = PromptTokenCount {
        tokens: 990,
        source: "openai-responses-serialized-request-estimate".to_string(),
        model: "measurement-tokenizer".to_string(),
        accuracy: PromptTokenAccuracy::HeuristicEstimate,
        base_estimate_tokens: 990,
        calibration_key: Some(7),
        calibration_shape: Some(9),
    };
    let binding = ModelAttemptBinding {
        requested_alias: "requested-route".to_string(),
        route_id: "route-actual".to_string(),
        route_revision: "r7".to_string(),
        provider_instance_id: "provider-1".to_string(),
        auth_account_id: "account-1".to_string(),
        physical_model: "actual-physical-model".to_string(),
        protocol: "openai-responses".to_string(),
        provider_adapter: "fixture".to_string(),
        provider_adapter_version: "1".to_string(),
        endpoint: "https://provider.invalid/v1".to_string(),
        request_session_id: Some("session-1".to_string()),
        capabilities: Vec::new(),
        observed_input_modalities: None,
        model_input_limits: Default::default(),
    };
    let route = vec![("model_binding".to_string(), json!(binding))];

    for _ in 0..2 {
        persist_model_usage(
            &bus,
            "context-1",
            "session-1",
            "attempt-usage-1",
            &route,
            &accumulator,
            Some(&measurement),
        )
        .await
        .unwrap();
    }

    let events = captured.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].id, "model_usage_attempt-usage-1");
    assert_eq!(events[0].payload["history_page"], page);
    assert_eq!(events[0].payload["usage"]["input_tokens"], 1_000);
    assert_eq!(events[0].payload["usage"]["cached_input_tokens"], 800);
    assert_eq!(events[0].payload["usage_schema_version"], 2);
    assert_eq!(events[0].payload["model"], "actual-physical-model");
    assert_eq!(events[0].payload["requested_model"], "requested-route");
    assert_eq!(events[0].payload["model_route_id"], "route-actual");
    assert_eq!(
        events[0].payload["prompt_measurement_model"],
        "measurement-tokenizer"
    );
    assert_eq!(events[0].payload["local_base_estimate_tokens"], 990);
}

#[test]
fn activation_admission_class_is_runtime_owned_and_deterministic() {
    let event =
        |event_type: &str, topic: &str, payload: serde_json::Map<String, serde_json::Value>| {
            Event::new(
                format!("class-{topic}"),
                "fixture".to_string(),
                event_type.to_string(),
                topic.to_string(),
                payload,
            )
        };
    assert_eq!(
        activation_admission_class(&event(
            TYPE_USER_MESSAGE,
            "chat/user_message",
            serde_json::Map::new(),
        )),
        AdmissionClass::InteractiveControl
    );
    assert_eq!(
        activation_admission_class(&event(
            TYPE_TOOL_OUTPUT,
            "chat/thread_completion_ready",
            serde_json::Map::new(),
        )),
        AdmissionClass::Delivery
    );
    assert_eq!(
        activation_admission_class(&event(
            TYPE_TOOL_OUTPUT,
            "objective/resume",
            serde_json::Map::new(),
        )),
        AdmissionClass::Objective
    );
    assert_eq!(
        activation_admission_class(&event(
            TYPE_TOOL_OUTPUT,
            "chat/schedule_due",
            serde_json::Map::new(),
        )),
        AdmissionClass::ScheduledBackground
    );
    assert_eq!(
        activation_admission_class(&event(
            TYPE_TOOL_OUTPUT,
            "runtime/context_maintenance",
            serde_json::Map::from_iter([("schedule_id".to_string(), json!("schedule-1"),)]),
        )),
        AdmissionClass::Maintenance,
        "explicit Runtime maintenance must not be reclassified by an incidental schedule field"
    );
}

#[test]
fn legacy_plan_output_matches_any_issued_effect_and_one_checkpoint_gap() {
    let plan_id = "plan-history-fixture";
    for sequence in 1..=5 {
        let effect_id =
            crate::plan_execution::deterministic_plan_effect_id(plan_id, sequence).unwrap();
        assert_eq!(
            legacy_plan_effect_sequence(&effect_id, plan_id, 5).unwrap(),
            Some(sequence)
        );
    }
    let unrelated = crate::plan_execution::deterministic_plan_effect_id("other-plan", 2).unwrap();
    assert_eq!(
        legacy_plan_effect_sequence(&unrelated, plan_id, 5).unwrap(),
        None
    );
}

#[test]
fn session_delta_contract_digest_fences_principal_posture_annotations_harness_and_capabilities() {
    use crate::memory::{
        ContextCapabilityBindingRecord, ExecutionTargetKind, ExecutionTargetRecord,
        ExecutionTargetStatus,
    };
    use crate::orchestrator::context::{EvaluationModelPolicy, ExecutionTargetAccessView};
    use crate::session_io::response::ReturnBinding;

    let mut binding_a = ReturnBinding::new("t1", 1, "eval-a", false);
    binding_a.annotation_observation_refs = vec!["@e1".into()];
    let mut binding_b = ReturnBinding::new("t2", 2, "eval-b", false);
    binding_b.annotation_observation_refs = vec!["@e99".into()];
    let policy = EvaluationModelPolicy {
        primary: "gpt-6.2-sol".into(),
        agent_allowed: vec!["gpt-6.2-sol".into()],
    };
    let cap_record = ContextCapabilityBindingRecord {
        context_id: "ctx".into(),
        capability_id: "cap-1".into(),
        enabled: true,
        revision: 1,
        updated_at: Utc::now(),
    };
    let target_record = ExecutionTargetRecord {
        id: "target-1".into(),
        revision: 1,
        owner_principal_id: None,
        provider_node_id: None,
        kind: ExecutionTargetKind::InProcessLocal,
        name: "Local".into(),
        status: ExecutionTargetStatus::Online,
        platform: None,
        workspace_root: None,
        capabilities: vec![],
        metadata: json!({}),
        policy_digest: "sha256:p".into(),
        created_at: Utc::now(),
        updated_at: Utc::now(),
        last_seen_at: None,
    };
    let access_view = ExecutionTargetAccessView {
        target_id: "target-1".into(),
        authorization_mode: "global".into(),
        matching_scopes: vec![],
    };

    let mut inputs = SessionDeltaContractInputs {
        legacy_contract_digest: "sha256:legacy",
        agent_id: "agent-a",
        context_id: "ctx",
        session_id: "sess",
        initiating_principal_id: Some("alice"),
        posture: SessionPosture::Chat,
        omit_language_card: true,
        response_annotations: ResponseAnnotationProtocol::Off,
        harness_profile: Some("profile-a"),
        harness_binding: Some("binding-a"),
        runtime_directive: Some(("work", "directive-a")),
        return_binding: &binding_a,
        capability_bindings: &[],
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &policy,
    };
    let baseline = session_delta_contract_digest(&inputs);
    let route = |inputs: &SessionDeltaContractInputs<'_>| {
        delta_provider_scope(inputs, &session_delta_contract_digest(inputs))
    };
    assert_eq!(route(&inputs), baseline, "chat keeps its original scope");
    inputs.posture = SessionPosture::Work;
    let work = route(&inputs);
    let local = session_delta_contract_digest(&inputs);
    inputs.session_id = "different session";
    inputs.context_id = "different context";
    assert_ne!(local, session_delta_contract_digest(&inputs));
    assert_eq!(work, route(&inputs));
    inputs.initiating_principal_id = Some("bob");
    assert_ne!(work, route(&inputs));
    inputs.initiating_principal_id = Some("alice");
    inputs.agent_id = "agent-b";
    assert_ne!(work, route(&inputs));
    inputs.agent_id = "agent-a";
    inputs.legacy_contract_digest = "changed-custom";
    assert_ne!(work, route(&inputs));
    inputs.initiating_principal_id = None;
    assert_eq!(route(&inputs), session_delta_contract_digest(&inputs));
    // Delivery identity and observation refs live inside TurnEntry/ReturnBinding
    // delta blocks and must NOT invalidate the session seed contract.
    assert_eq!(
        baseline,
        session_delta_contract_digest(&SessionDeltaContractInputs {
            legacy_contract_digest: "sha256:legacy",
            agent_id: "agent-a",
            context_id: "ctx",
            session_id: "sess",
            initiating_principal_id: Some("alice"),
            posture: SessionPosture::Chat,
            omit_language_card: true,
            response_annotations: ResponseAnnotationProtocol::Off,
            harness_profile: Some("profile-a"),
            harness_binding: Some("binding-a"),
            runtime_directive: Some(("work", "directive-a")),
            return_binding: &binding_b,
            capability_bindings: &[],
            execution_targets: &[],
            execution_target_access: &[],
            evaluation_model_policy: &policy,
        })
    );

    let principal_bob = session_delta_contract_digest(&SessionDeltaContractInputs {
        legacy_contract_digest: "sha256:legacy",
        agent_id: "agent-a",
        context_id: "ctx",
        session_id: "sess",
        initiating_principal_id: Some("bob"),
        posture: SessionPosture::Chat,
        omit_language_card: true,
        response_annotations: ResponseAnnotationProtocol::Off,
        harness_profile: Some("profile-a"),
        harness_binding: Some("binding-a"),
        runtime_directive: Some(("work", "directive-a")),
        return_binding: &binding_a,
        capability_bindings: &[],
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &policy,
    });
    assert_ne!(baseline, principal_bob);

    let posture_work = session_delta_contract_digest(&SessionDeltaContractInputs {
        legacy_contract_digest: "sha256:legacy",
        agent_id: "agent-a",
        context_id: "ctx",
        session_id: "sess",
        initiating_principal_id: Some("alice"),
        posture: SessionPosture::Work,
        omit_language_card: true,
        response_annotations: ResponseAnnotationProtocol::Off,
        harness_profile: Some("profile-a"),
        harness_binding: Some("binding-a"),
        runtime_directive: Some(("work", "directive-a")),
        return_binding: &binding_a,
        capability_bindings: &[],
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &policy,
    });
    assert_ne!(baseline, posture_work);

    let annotations_on = session_delta_contract_digest(&SessionDeltaContractInputs {
        legacy_contract_digest: "sha256:legacy",
        agent_id: "agent-a",
        context_id: "ctx",
        session_id: "sess",
        initiating_principal_id: Some("alice"),
        posture: SessionPosture::Chat,
        omit_language_card: true,
        response_annotations: ResponseAnnotationProtocol::On,
        harness_profile: Some("profile-a"),
        harness_binding: Some("binding-a"),
        runtime_directive: Some(("work", "directive-a")),
        return_binding: &ReturnBinding::new("t1", 1, "eval-a", true),
        capability_bindings: &[],
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &policy,
    });
    assert_ne!(baseline, annotations_on);

    let digest_with_targets = |targets: &[ExecutionTargetRecord],
                               access: &[ExecutionTargetAccessView]| {
        session_delta_contract_digest(&SessionDeltaContractInputs {
            legacy_contract_digest: "sha256:legacy",
            agent_id: "agent-a",
            context_id: "ctx",
            session_id: "sess",
            initiating_principal_id: Some("alice"),
            posture: SessionPosture::Chat,
            omit_language_card: false,
            response_annotations: ResponseAnnotationProtocol::Off,
            harness_profile: Some("profile-b"),
            harness_binding: Some("binding-a"),
            runtime_directive: Some(("work", "directive-a")),
            return_binding: &binding_a,
            capability_bindings: std::slice::from_ref(&cap_record),
            execution_targets: targets,
            execution_target_access: access,
            evaluation_model_policy: &policy,
        })
    };
    let access = std::slice::from_ref(&access_view);
    let digest =
        |target: &ExecutionTargetRecord| digest_with_targets(std::slice::from_ref(target), access);
    let mut target = target_record;
    let unseen = digest(&target);
    assert_ne!(baseline, unseen);
    let now = Utc::now();
    target.last_seen_at = Some(now);
    let ready = digest(&target);
    assert_ne!(unseen, ready);
    target.last_seen_at = Some(now + chrono::Duration::minutes(10));
    assert_eq!(
        digest(&target),
        ready,
        "a heartbeat alone must preserve the key"
    );
    assert_ne!(digest_with_targets(&[], access), ready);
    assert_ne!(
        digest_with_targets(std::slice::from_ref(&target), &[]),
        ready
    );
    let mut scoped = access_view.clone();
    scoped
        .matching_scopes
        .push(crate::memory::ExecutionTargetAuthorizationScope::Thread);
    assert_ne!(
        digest_with_targets(std::slice::from_ref(&target), &[scoped]),
        ready
    );
    for change in [
        (|t: &mut ExecutionTargetRecord| t.revision += 1) as fn(&mut ExecutionTargetRecord),
        |t| t.status = ExecutionTargetStatus::Offline,
        |t| t.owner_principal_id = Some("other".into()),
        |t| t.policy_digest = "changed".into(),
        |t| t.capabilities.push("new".into()),
        |t| t.metadata = json!({"last_seen_at": "nested metadata stays significant"}),
        |t| t.workspace_root = Some("/different".into()),
    ] {
        let mut different = target.clone();
        change(&mut different);
        assert_ne!(digest(&different), ready);
    }
}

#[test]
fn session_directory_structural_fingerprint_ignores_active_session_activity_but_fences_siblings_and_principals(
) {
    use crate::memory::{
        SessionAttentionState, SessionContextSharing, SessionRecord, SessionStatus,
    };
    use crate::orchestrator::context::{ProjectedSession, SessionProjection};

    let now = Utc::now();
    let make_session = |id: &str| SessionRecord {
        id: id.into(),
        agent_id: "agent".into(),
        context_id: "ctx".into(),
        parent_session_id: None,
        title: id.into(),
        status: SessionStatus::Active,
        model_alias: None,
        reasoning_effort: None,
        permission_mode: None,
        sandbox_mode: None,
        default_target_id: None,
        context_sharing: SessionContextSharing::Shared,
        created_at: now,
        updated_at: now,
        last_activity_at: now,
        attention_state: SessionAttentionState::Active,
        attention_revision: 1,
        attention_reason: None,
        attention_changed_at: None,
        attention_event_id: None,
    };
    let active = ProjectedSession {
        session: make_session("sess-active"),
        projection: SessionProjection::Full,
        principal_ids: vec!["alice".into()],
        active_activation_ids: vec!["act-1".into()],
        active_objective_ids: vec![],
    };
    let sibling = ProjectedSession {
        session: make_session("sess-sibling"),
        projection: SessionProjection::MetadataOnly,
        principal_ids: vec!["alice".into()],
        active_activation_ids: vec![],
        active_objective_ids: vec![],
    };
    let fp1 =
        session_directory_structural_fingerprint(&[active.clone(), sibling.clone()], "sess-active");

    let mut active_moved = active.clone();
    active_moved.session.last_activity_at = now + chrono::Duration::seconds(30);
    active_moved.active_activation_ids = vec!["act-2".into()];
    assert_eq!(
        fp1,
        session_directory_structural_fingerprint(
            &[active_moved.clone(), sibling.clone()],
            "sess-active"
        ),
        "Active session's own activity timestamp and activation ID must not break cross-turn cache"
    );

    let mut new_principal = active_moved.clone();
    new_principal.principal_ids.push("bob".into());
    assert_ne!(
        fp1,
        session_directory_structural_fingerprint(&[new_principal, sibling.clone()], "sess-active")
    );

    let mut sibling_moved = sibling;
    sibling_moved.session.last_activity_at = now + chrono::Duration::seconds(30);
    sibling_moved.active_activation_ids = vec!["sib-act".into()];
    assert_ne!(
        fp1,
        session_directory_structural_fingerprint(&[active_moved, sibling_moved], "sess-active")
    );
}

#[test]
fn additive_mind_uses_visible_rows_and_contiguous_versions_not_block_count() {
    let view = |version: u64, frames: &str| Message {
        role: "user".into(),
        content: format!(
            "Context:\n(context (inbox) (observation-state) (mind {frames}) \
             (kernel (version {version})) (evaluation-environment) (evaluate))"
        ),
        name: None,
        tool_calls: None,
        tool_call_id: None,
    };
    let frames: String = (1..=150)
        .map(|v| {
            format!(
        "(frame (id f{v}) (revision 1) (created-version {v}) (updated-version {v}) (body fact))"
    )
        })
        .collect();
    let base = view(0, "");
    let project = |v| {
        current_evaluation_forms(
            &base,
            &view(v, &frames),
            "Context:",
            Some(0),
            Some((0, v)),
            None,
        )
    };
    let plan = project(150).unwrap().mind;
    let mut receipts = Vec::new();
    for v in 1..=150 {
        let body = json!({
            "status":"committed", "transaction_id":format!("tx-{v}"),
            "before_version":v-1, "after_version":v,
            "changes":[{"operation":"create","target":format!("f{v}"),"detail":null}],
            "token_effect":{"accounting":"test","scope":"test","estimated_before":50,
                "estimated_after":60,"estimated_immediate_relief":0,"estimated_eventual_relief":0}
        });
        let mut event = Event::new(
            format!("output-{v}"),"Runtime".into(),TYPE_TOOL_OUTPUT.into(),"chat/tool_output".into(),
            json!({"tool_name":"context_tx","text":body.to_string(),"attempt_id":"attempt","tool_call_id":format!("c{v}")}).as_object().unwrap().clone(),
        );
        event.sequence = Some(v);
        receipts.push(event);
    }
    assert_eq!(plan.verify(&receipts, &[]).unwrap().blocks.len(), 150);
    receipts.remove(130);
    assert!(plan.verify(&receipts, &[]).is_none());
    assert!(project(u64::MAX).is_none());
}

#[test]
fn delta_mind_requires_an_exact_projection_and_contiguous_additive_receipts() {
    let view = |version: u64, mind: &str, state: &str| Message {
        role: "user".into(),
        content: format!(
            "Context:\n(context (inbox (observation (ref @e1))) (observation-state {state}) \
             (mind {mind}) (kernel (version {version})) (evaluation-environment) (evaluate))"
        ),
        name: None,
        tool_calls: None,
        tool_call_id: None,
    };
    let old = "(frame (id old) (revision 1) (created-version 1) (updated-version 1) (body stable))";
    let seed = view(1, old, "");
    let added = "(frame (id added) (revision 1) (created-version 2) (updated-version 2) (sources @e1) (body result))";
    let edge = "(relation (subject added) (type supports) (object old) (created-version 3))";
    let current = view(
        3,
        &format!("{old} {added} (relations {edge})"),
        "(state (ref @e1) (usage (referenced-by-active-frames 1)))",
    );
    let diff = |now: &Message| {
        current_evaluation_forms(&seed, now, "Context:", Some(1), Some((1, 3)), None)
    };
    let plan = diff(&current).unwrap().mind;
    for (from, to) in [
        ("(body stable)", "(body overwritten)"),
        ("(body stable)", "(protected true) (body stable)"),
        ("(revision 1)", "(revision 2)"),
        ("(type supports)", "(type supersedes)"),
        ("(created-version 3)", "(created-version 2)"),
        (
            "(referenced-by-active-frames 1)",
            "(referenced-by-active-frames 2)",
        ),
        ("(usage ", "(protected true) (usage "),
        ("(usage ", "(usage (recall-count-total 1) "),
        ("(observation (ref @e1))", "(observation (ref @e2))"),
        (
            "(relations ",
            "(checkpoints (checkpoint invalid)) (relations ",
        ),
    ] {
        let mut changed = current.clone();
        changed.content = current.content.replace(from, to);
        assert!(diff(&changed).is_none(), "unexpectedly allowed {to}");
    }
    let observation = receipt_delta_test_observation("input", 1);
    let observations = &[observation];
    let receipt = |before: u64, operation: &str, detail: &str| {
        let after = before + 1;
        let body = json!({
            "status":"committed","transaction_id":format!("tx-{after}"),
            "before_version":before, "after_version":after,
            "changes":[{"operation":operation,"target":"added","detail":detail}],
            "token_effect":{"accounting":"test","scope":"test","estimated_before":50,
                "estimated_after":60,"estimated_immediate_relief":0,"estimated_eventual_relief":0}
        });
        let mut event = Event::new(
            format!("output-{after}"),"Runtime".into(),TYPE_TOOL_OUTPUT.into(),"chat/tool_output".into(),
            json!({"tool_name":"context_tx","text":body.to_string(),"attempt_id":"attempt","tool_call_id":format!("c{after}")}).as_object().unwrap().clone(),
        );
        event.sequence = Some(after + 10);
        event
    };
    let a = receipt(1, "derive", "input");
    let b = receipt(2, "relate", "supports old");
    // A writer can cite a projected source whose body is outside the reader's
    // inbox. Only its pre-resolved display label may witness the receipt.
    let mut nonresident = diff(&current).unwrap().mind;
    assert!(nonresident.verify(&[a.clone(), b.clone()], &[]).is_none());
    assert!(nonresident.bind_source_labels(&HashMap::from([("input".into(), "@e1".into())])));
    assert!(nonresident.verify(&[a.clone(), b.clone()], &[]).is_some());
    let conflicting = receipt_delta_test_observation("different", 1);
    assert!(nonresident
        .verify(&[a.clone(), b.clone()], &[conflicting])
        .is_none());
    assert!(!nonresident.bind_source_labels(&HashMap::from([("other".into(), "@e1".into())])));
    let verified = plan.verify(&[a.clone(), b.clone()], observations).unwrap();
    assert_eq!(verified.blocks.len(), 2);
    assert!(verified.blocks[0].text.contains(added));
    assert!(verified.blocks[1].text.contains(edge));
    // A missing third version must be proven by its own call, commit
    // and receipt. Neither the peer transcript nor an unbound receipt is
    // authorized by the current Mind projection alone.
    {
        use sha2::{Digest, Sha256};
        let evidence = |source: &Event, index: u64| {
            let model = format!("model-{index}");
            let tx_id = format!("ctx_tx_model_{:x}", Sha256::digest(model.as_bytes()));
            let mut body: serde_json::Value =
                serde_json::from_str(source.payload["text"].as_str().unwrap()).unwrap();
            body["transaction_id"] = json!(tx_id);
            let mut output = source.clone();
            let make = |id: String, kind: &str, topic: &str| {
                Event::new(
                    id,
                    "Agent-Context".into(),
                    kind.into(),
                    topic.into(),
                    Default::default(),
                )
            };
            let mut call = make(
                format!("call-{index}"),
                TYPE_AGENT_CALL,
                "chat/assistant_call",
            );
            let mut tx = make(
                tx_id,
                crate::event::TYPE_CONTEXT_TRANSACTION,
                "chat/context_tx_committed",
            );
            call.payload
                .insert("attempt_id".into(), source.payload["attempt_id"].clone());
            call.payload
                .insert("call_id".into(), source.payload["tool_call_id"].clone());
            for key in ["before_version", "after_version", "changes"] {
                tx.payload.insert(key.into(), body[key].clone());
            }
            tx.payload.insert(
                "scope_hash".into(),
                json!(format!("sha256:{:x}", Sha256::digest(b"scope"))),
            );
            output
                .payload
                .insert("assistant_call_event_id".into(), json!(call.id));
            output
                .payload
                .insert("text".into(), json!(body.to_string()));
            for (pos, row) in [&mut call, &mut tx, &mut output].into_iter().enumerate() {
                row.sequence = Some(index * 3 + pos as u64);
                for key in [
                    "root_turn_id",
                    "thread_id",
                    "activation_id",
                    "session_id",
                    "model_attempt_id",
                ] {
                    row.payload.insert(key.into(), json!(model));
                }
            }
            [call, tx, output]
        };
        let proof = [evidence(&a, 2), evidence(&b, 3)].concat();
        let local = &proof[..3];
        let empty = BTreeSet::new();
        let mut req = SessionDeltaCacheRequest {
            context_id: "ctx",
            principal_id: Some("same"),
            max_bytes: 65536,
            session_id: "model-2",
            root_turn_id: "model-2",
            activation_id: "a",
            event_sequence_upper_bound: 11,
            event_visibility_snapshot: None,
            legacy_contract_digest: "l",
            session_contract_digest: "s",
            posture: SessionPosture::Chat,
            allow_cross_turn: false,
            allow_bound_turn: false,
            split_state: true,
            context_version: 3,
            session_directory_fingerprint: "",
            observation_state_fingerprint: "",
            pressure_level: "normal",
            mind_source_labels: None,
            retired_observation_ids: &empty,
            context_observations: observations,
            media: &HashMap::new(),
            protocol: ResponseAnnotationProtocol::On,
            current_context_message: &current,
            context_message_prefix: "Context:",
        };
        // A separate version can retire an observation which the reader
        // never saw. The peer's reason, target and call are not model data.
        let disjoint = BTreeSet::from(["added".to_owned()]);
        // Use an unrelated target for this synthetic receipt. The visible
        // Mind itself must stay identical to the seed.
        let unchanged = view(2, old, "");
        let foreign = BTreeSet::from(["hidden-output".to_owned()]);
        let req_peer = SessionDeltaCacheRequest {
            context_version: 2,
            current_context_message: &unchanged,
            root_turn_id: "reader",
            retired_observation_ids: &foreign,
            ..req
        };
        let retire = current_evaluation_forms(
            &seed,
            &unchanged,
            "Context:",
            Some(1),
            Some((1, 2)),
            Some((
                &prompt_cache_transport_seed("l".into(), &seed, BTreeSet::new(), vec![]),
                &req_peer,
            )),
        )
        .unwrap()
        .mind;
        let mut retired_receipt = receipt(1, "retire", "private-reason");
        let mut parsed: serde_json::Value =
            serde_json::from_str(retired_receipt.payload["text"].as_str().unwrap()).unwrap();
        parsed["changes"][0]["target"] = json!("hidden-output");
        retired_receipt
            .payload
            .insert("text".into(), json!(parsed.to_string()));
        let evidence_rows = evidence(&retired_receipt, 2);
        assert!(retire.verify(&evidence_rows, observations).is_none());
        let advanced = retire
            .verify_shared(&evidence_rows, &[], &req_peer)
            .unwrap();
        assert_eq!(advanced.blocks.len(), 1);
        assert!(advanced.calls.is_empty());
        assert_eq!(
            advanced.blocks[0].text,
            "(context-delta (operation append-mind) (from-version 1) (to-version 2))"
        );
        assert!(retire
            .verify_shared(&evidence_rows[1..], &[], &req_peer)
            .is_none());
        assert!(retire
            .verify_shared(
                &evidence_rows,
                &[],
                &SessionDeltaCacheRequest {
                    retired_observation_ids: &disjoint,
                    ..req_peer
                }
            )
            .is_none());
        let conflicting = [receipt_delta_test_observation("hidden-output", 1)];
        assert!(retire
            .verify_shared(
                &evidence_rows,
                &[],
                &SessionDeltaCacheRequest {
                    context_observations: &conflicting,
                    ..req_peer
                }
            )
            .is_none());
        assert!(retire
            .verify_shared(&evidence(&receipt(1, "revise", "x"), 2), &[], &req_peer)
            .is_none());
        let shared = plan.verify_shared(&proof, local, &req).unwrap();
        assert_eq!(shared.calls.len(), 1);
        assert_eq!(shared.blocks[1].text, verified.blocks[1].text);
        assert!(plan.verify_shared(&proof, &[], &req).is_none());
        for missing in 3..6 {
            let mut bad = proof.clone();
            bad.remove(missing);
            assert!(plan.verify_shared(&bad, local, &req).is_none());
        }
        for (row, key) in [
            (3, "activation_id"),
            (3, "call_id"),
            (4, "root_turn_id"),
            (4, "changes"),
            (4, "scope_hash"),
            (5, "model_attempt_id"),
            (5, "session_id"),
            (5, "thread_id"),
            (5, "assistant_call_event_id"),
        ] {
            let mut bad = proof.clone();
            bad[row].payload.insert(key.into(), json!("wrong"));
            assert!(plan.verify_shared(&bad, local, &req).is_none(), "{key}");
        }
        req.event_sequence_upper_bound = 10;
        assert!(plan.verify_shared(&proof, local, &req).is_none());
        req.event_sequence_upper_bound = 11;
        let retired = BTreeSet::from([proof[5].id.clone()]);
        req.retired_observation_ids = &retired;
        assert!(plan.verify_shared(&proof, local, &req).is_none());
    }
    let history = [
        verified.blocks[0].clone(),
        prompt_cache_turn_entry_delta("r", "old", 3, vec![delta_atom("old-evaluation")]),
        verified.blocks[1].clone(),
        prompt_cache_turn_entry_delta("r", "new", 4, diff(&current).unwrap().forms),
    ];
    let segmented = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![ModelTextPart {
                text: seed.content.clone(),
                cache_boundary_after: true,
                cache_boundary_candidate_after: false,
            }],
            prompt_cache_key: None,
        },
    )
    .unwrap();
    let tail=ModelTextPart {
        text:"\n(current-response-annotations (source (ref @e3) (response-annotation-receipt (state accepted))))".into(),
        cache_boundary_after:false,cache_boundary_candidate_after:false,
    };
    let compact = compact_delta_message(&segmented, &history, Some(&tail))
        .unwrap()
        .unwrap();
    let compact = segmented_model_text(&compact).unwrap();
    assert_eq!(compact.parts.last(), Some(&tail));
    let wire = compact.visible_text();
    assert_eq!(wire.matches("(mind-encoding ").count(), 1);
    assert_eq!(wire.matches("(operation append-mind)").count(), 2);
    assert!(!wire.contains("old-evaluation"));
    assert!(wire.contains(added) && wire.contains(edge));
    assert!(verified
        .blocks
        .iter()
        .all(|block| !block.text.contains("body stable")));
    assert!(plan
        .verify(std::slice::from_ref(&a), observations)
        .is_none());
    assert!(plan.verify(&[b.clone(), a.clone()], observations).is_none());
    assert!(plan
        .verify(&[a.clone(), b.clone(), b.clone()], observations)
        .is_none());
    assert!(plan
        .verify(
            &[a.clone(), receipt(2, "relate", "other old")],
            observations
        )
        .is_none());
    assert!(plan
        .verify(&[receipt(1, "derive", "other"), b.clone()], observations)
        .is_none());
    for op in [
        "revise",
        "unrelate",
        "protect",
        "retire",
        "restore",
        "place",
        "checkpoint",
        "rollback",
        "drop-checkpoint",
        "finalize-retirement",
    ] {
        assert!(
            plan.verify(&[a.clone(), receipt(2, op, "supports old")], observations)
                .is_none(),
            "{op}"
        );
    }
}

#[test]
fn delta_mind_preserves_checkpoints_and_protection_only_on_verified_additions() {
    let view = |version: u64, frames: &str, checkpoints: &str| {
        Message {
        role: "user".into(),
        content: format!(
            "Context:\n(context (inbox) (observation-state) (mind {frames} (checkpoints {checkpoints})) \
             (kernel (version {version})) (evaluation-environment) (evaluate))"
        ),
        name: None,
        tool_calls: None,
        tool_call_id: None,
    }
    };
    let old = "(checkpoint (id old) (created-version 1) (frames 0) (relations 0))";
    let saved = "(checkpoint (id saved) (created-version 2) (frames 1) (relations 0))";
    let frame = "(frame (id note) (revision 1) (created-version 2) (updated-version 2) (protected true) (body fact))";
    let seed = view(1, "", old);
    let diff = |current: &Message| {
        current_evaluation_forms(&seed, current, "Context:", Some(0), Some((1, 2)), None)
    };
    let now = view(2, frame, &format!("{old} {saved}"));
    let plan = diff(&now).unwrap().mind;
    let receipt = |changes: serde_json::Value| {
        let body = json!({
            "status":"committed","transaction_id":"tx","before_version":1,"after_version":2,
            "changes":changes,
            "token_effect":{"accounting":"test","scope":"test","estimated_before":50,
                "estimated_after":60,"estimated_immediate_relief":0,"estimated_eventual_relief":0}
        });
        let mut event = Event::new(
            "out".into(), "Runtime".into(), TYPE_TOOL_OUTPUT.into(), "chat/tool_output".into(),
            json!({"tool_name":"context_tx","text":body.to_string(),"attempt_id":"attempt","tool_call_id":"call"}).as_object().unwrap().clone(),
        );
        event.sequence = Some(15);
        event
    };
    let create = json!({"operation":"create","target":"note"});
    let protect = json!({"operation":"protect","target":"note"});
    let save = json!({"operation":"checkpoint","target":"saved","detail":"frames=1"});
    let proof = receipt(json!([create, protect, save]));
    let verified = plan.verify(std::slice::from_ref(&proof), &[]).unwrap();
    assert_eq!(verified.blocks.len(), 1);
    let block = &verified.blocks[0].text;
    assert_eq!(block.matches(frame).count(), 1);
    assert_eq!(block.matches(saved).count(), 1);
    assert!(!block.contains(old));
    for changes in [
        json!([create, save]),
        json!([protect, create, save]),
        json!([create, protect, protect, save]),
        json!([create, protect]),
        json!([create,protect,{"operation":"checkpoint","target":"saved","detail":"frames=0"}]),
        json!([create,protect,{"operation":"checkpoint","target":"other","detail":"frames=1"}]),
        json!([create,protect,save,{"operation":"retire","target":"note"}]),
    ] {
        assert!(plan.verify(&[receipt(changes)], &[]).is_none());
    }
    for invalid in [
        saved.to_owned(),
        format!("{saved} {old}"),
        format!("{old} {saved} {saved}"),
        format!(
            "{old} {}",
            saved.replace("created-version 2", "created-version 3")
        ),
    ] {
        assert!(diff(&view(2, frame, &invalid)).is_none());
    }
    let unprotected = view(
        2,
        &frame.replace(" (protected true)", ""),
        &format!("{old} {saved}"),
    );
    assert!(diff(&unprotected)
        .unwrap()
        .mind
        .verify(&[proof], &[])
        .is_none());
    let only = view(
        2,
        "",
        &format!("{old} {}", saved.replace("frames 1", "frames 0")),
    );
    let only_save =
        receipt(json!([{"operation":"checkpoint","target":"saved","detail":"frames=0"}]));
    assert!(diff(&only)
        .unwrap()
        .mind
        .verify(&[only_save], &[])
        .is_some());
}

#[test]
fn delta_receipt_identity_encoding_preserves_distinct_retry_attempts() {
    use crate::orchestrator::orchestrator::terminal_and_cache::annotation_tail;
    let source = |i: usize, attempt: &str| {
        crate::sexpr::parse(&format!("(source (ref @e{i}) (response-annotation-receipt (version 1) (protocol on) (source-event call_{attempt}) (source-seq {i}) (activation work_{i}) (model-attempt {attempt}) (execution t) (generation 2) (state accepted) (accepted (record (kind intent) (call-id c{i}))) (diagnostic-count 0) (omitted-diagnostics 0) (truncated false)))")).unwrap()
    };
    let rows = vec![source(1, "work_1_response_retry_2"), source(2, "work_2")];
    let SExpr::List(items) = annotation_tail(rows.clone()) else {
        panic!()
    };
    assert!(items[1].get_path(&["identity-encoding"]).is_some());
    for (original, wire) in rows.iter().zip(&items[2..]) {
        let a = original.get_path(&["response-annotation-receipt"]).unwrap();
        let b = wire.get_path(&["response-annotation-receipt"]).unwrap();
        for key in ["state", "accepted", "source-event", "source-seq"] {
            assert_eq!(a.get_path(&[key]), b.get_path(&[key]));
        }
        let SExpr::Atom(id) = b.get_path(&["source-event"]).unwrap() else {
            panic!()
        };
        let attempt = SExpr::Atom(id.strip_prefix("call_").unwrap().to_owned());
        assert!(b.get_path(&["model-attempt"]).is_none());
        assert_eq!(a.get_path(&["model-attempt"]), Some(&attempt));
        assert_eq!(
            b.get_path(&["activation"]).unwrap_or(&attempt),
            a.get_path(&["activation"]).unwrap()
        );
    }
    let mut mismatched = rows;
    mismatched[1]
        .set_path(
            &["response-annotation-receipt", "source-event"],
            SExpr::Atom("other".into()),
        )
        .unwrap();
    let mixed = annotation_tail(mismatched).to_string();
    assert!(!mixed.contains("identity-encoding"));
    assert_eq!(mixed.matches("(model-attempt ").count(), 2);
}

#[test]
fn delta_receipt_common_fields_are_lossless_and_local_to_one_scope() {
    use crate::orchestrator::orchestrator::terminal_and_cache::annotation_tail;
    let source = |i, gen| {
        let state = if i == 1 {
            "(state none_accepted) (accepted)"
        } else {
            "(state accepted) (accepted (record (kind intent) (call-id c)))"
        };
        crate::sexpr::parse(&format!("(source (ref @e{i}) (response-annotation-receipt (version 1) (protocol on) (source-event source{i}) (source-seq {i}) (activation a{i}) (model-attempt m{i}) (execution T) (generation {gen}) {state} (diagnostic-count 0) (omitted-diagnostics 0) (truncated false)))")).unwrap()
    };
    let a = source(1, 1);
    let b = source(2, 1);
    let full = delta_list("current-response-annotations", vec![a.clone(), b.clone()]);
    let compact = annotation_tail(vec![a.clone(), b.clone()]);
    assert!(compact.to_string().len() < full.to_string().len());
    let SExpr::List(fields) = &compact else {
        panic!()
    };
    assert_eq!(fields.len(), 4);
    for (old, row) in [&a, &b].into_iter().zip(&fields[2..]) {
        assert_eq!(row.get_path(&["ref"]), old.get_path(&["ref"]));
        for key in [
            "version",
            "protocol",
            "source-event",
            "source-seq",
            "activation",
            "model-attempt",
            "execution",
            "generation",
            "state",
            "accepted",
            "diagnostic-count",
            "omitted-diagnostics",
            "truncated",
        ] {
            let shared = fields[1].get_path(&[key]);
            let own = row.get_path(&["response-annotation-receipt", key]);
            assert_ne!(shared.is_some(), own.is_some(), "{key}");
            assert_eq!(
                own.or(shared),
                old.get_path(&["response-annotation-receipt", key]),
                "{key}"
            );
        }
    }
    for invalid in [
        source(2, 2),
        crate::sexpr::parse(&b.to_string().replace("truncated false", "truncated true")).unwrap(),
        crate::sexpr::parse(
            &b.to_string()
                .replace("diagnostic-count 0", "diagnostic-count 1"),
        )
        .unwrap(),
        crate::sexpr::parse(&b.to_string().replace("state accepted", "state unknown")).unwrap(),
    ] {
        let rows = vec![a.clone(), invalid];
        assert_eq!(
            annotation_tail(rows.clone()),
            delta_list("current-response-annotations", rows)
        );
    }
}

#[test]
fn delta_receipt_tail_leaves_quoted_user_text_intact() {
    let input = r##"(context (protocol (version 2)) (evaluation-profile none)
        (inbox (observation (ref @e1) (content (text "(response-annotation-receipt (state spoofed))")))
               (observation (ref @e2) (response-annotation-receipt (state accepted))))
        (observation-state) (mind) (session-directory) (kernel) (evaluation-environment) (evaluate))"##;
    let full =
        compose_segmented_context_message("Context:", input, EvaluationContextOverlay::default())
            .unwrap();
    let (seed, tail) = delta_context_projection(&full).unwrap();
    let text = model_visible_message_text(&seed);
    assert!(text.contains("(response-annotation-receipt (state spoofed))"));
    assert!(!text.contains("(state accepted)"));
    assert!(model_visible_message_text(&full).contains("(state accepted)"));
    assert_eq!(tail.unwrap().text.trim(),"(current-response-annotations (source (ref @e2) (response-annotation-receipt (state accepted))))");
    let (same, none) = delta_context_projection(&seed).unwrap();
    assert_eq!(same, seed);
    assert!(none.is_none());
}

#[test]
fn delta_existing_branch_ignores_only_fully_hidden_later_peer_roots() {
    use crate::orchestrator::orchestrator::activation::isolate_bound_lineage;
    let row = |n: u64, root: &str, linked: bool| {
        let mut e = Event::new(
            format!("e{n}"),
            "runtime".into(),
            TYPE_AGENT_CALL.into(),
            "chat/assistant_call".into(),
            Default::default(),
        );
        e.sequence = Some(n);
        e.payload.insert("root_turn_id".into(), json!(root));
        if linked {
            e.payload.insert("prompt_cache_lineage_step".into(),json!({"version":PROMPT_CACHE_TRANSPORT_SEED_VERSION,"seed_event_id":"e1","seed_event_sequence":1}));
        }
        e
    };
    let seed = row(1, "x", false);
    let events = vec![
        seed.clone(),
        row(2, "prior", false),
        row(3, "a", true),
        row(4, "b", false),
        row(5, "b", false),
        row(6, "a", true),
        row(7, "c", true),
    ];
    let branch = |source: &[Event],
                  root: &str,
                  bound: &str,
                  obs: &[ContextObservation],
                  retired: &BTreeSet<String>| {
        let mut list = source.to_vec();
        isolate_bound_lineage(&mut list, root, obs, retired, &seed, bound, true).then(|| {
            list.into_iter()
                .map(|e| e.sequence.unwrap())
                .collect::<Vec<_>>()
        })
    };
    let empty = BTreeSet::new();
    assert_eq!(
        branch(&events, "a", "e6", &[], &empty).unwrap(),
        [1, 2, 3, 6, 7]
    );
    assert!(branch(&events, "a", "e7", &[], &empty).is_none());
    assert!(branch(&events, "b", "e5", &[], &empty).is_none());
    let mut sibling = events.clone();
    sibling[6]
        .payload
        .get_mut("prompt_cache_lineage_step")
        .unwrap()["root_turn_id"] = json!("c");
    assert_eq!(
        branch(&sibling, "a", "e6", &[], &empty).unwrap(),
        [1, 2, 3, 6]
    );
    assert_eq!(
        branch(
            &sibling,
            "a",
            "e6",
            &[receipt_delta_test_observation("e7", 7)],
            &empty
        )
        .unwrap(),
        [1, 2, 3, 6, 7]
    );
    let visible = [receipt_delta_test_observation("e5", 5)];
    assert_eq!(
        branch(&events, "a", "e6", &visible, &empty).unwrap().len(),
        events.len()
    );
    assert_eq!(
        branch(&events, "a", "e6", &[], &BTreeSet::from(["e4".into()]))
            .unwrap()
            .len(),
        events.len()
    );
    let mut corrupt = events;
    corrupt[3].payload.remove("root_turn_id");
    assert!(branch(&corrupt, "a", "e6", &[], &empty).is_none());

    // The first request of A was frozen at 2. The seed owner X read an
    // image at 3/4 while that request was in flight. Neither event belongs
    // to A's snapshot, even though its *reply* reached storage later.
    let mut overlap = vec![
        seed.clone(),
        row(2, "x", false),
        row(3, "x", true),
        row(4, "x", false),
        row(5, "a", true),
        row(6, "a", true),
    ];
    for (i, e) in overlap.iter_mut().enumerate() {
        e.payload
            .insert("attempt_id".into(), json!(format!("a{i}")));
    }
    overlap[2]
        .payload
        .get_mut("prompt_cache_lineage_step")
        .unwrap()["root_turn_id"] = json!("x");
    overlap[3].event_type = TYPE_TOOL_OUTPUT.into();
    overlap[3].topic = "chat/tool_output".into();
    overlap[3].payload.insert("attempt_id".into(), json!("a2"));
    overlap[3]
        .payload
        .insert("has_attachments".into(), json!(1));
    // Older histories without a captured frontier keep the original guard.
    assert_eq!(branch(&overlap, "a", "e6", &[], &empty).unwrap().len(), 6);
    overlap[4].payload.insert("view_through".into(), json!(2));
    assert_eq!(
        branch(&overlap, "a", "e6", &[], &empty).unwrap(),
        [1, 2, 5, 6]
    );
    for id in ["e3", "e4"] {
        let current = [receipt_delta_test_observation(id, 4)];
        assert_eq!(
            branch(&overlap, "a", "e6", &current, &empty).unwrap().len(),
            6
        );
        assert_eq!(
            branch(&overlap, "a", "e6", &[], &BTreeSet::from([id.into()]))
                .unwrap()
                .len(),
            6
        );
    }
    // The parent's own branch must survive a hidden scheduler wake followed
    // by a child's call and response. Keep visible, retired or ambiguous rows.
    let mut child = overlap.clone();
    child[2] = row(3, "child", false);
    child[2].event_type = TYPE_TOOL_OUTPUT.into();
    child[2].topic = "chat/schedule_due".into();
    child[3]
        .payload
        .insert("root_turn_id".into(), json!("child"));
    // SQL projects absent call fields as explicit nulls. An incomplete
    // projection grants no exemption and must not panic.
    assert_eq!(branch(&child, "a", "e6", &[], &empty).unwrap().len(), 6);
    child[2].payload.insert("tool_call_id".into(), json!(null));
    child[2].payload.insert("tool_name".into(), json!(null));
    assert_eq!(
        branch(&child, "a", "e6", &[], &empty).unwrap(),
        [1, 2, 5, 6]
    );
    let wake = [receipt_delta_test_observation("e3", 3)];
    assert_eq!(branch(&child, "a", "e6", &wake, &empty).unwrap().len(), 6);
    assert_eq!(
        branch(&child, "a", "e6", &[], &BTreeSet::from(["e4".into()]))
            .unwrap()
            .len(),
        6
    );
    child[2]
        .payload
        .insert("tool_call_id".into(), json!("late"));
    assert_eq!(branch(&child, "a", "e6", &[], &empty).unwrap().len(), 6);
    child[2].payload.insert("tool_call_id".into(), json!(null));
    child[2].topic = "chat/tool_output".into();
    assert_eq!(branch(&child, "a", "e6", &[], &empty).unwrap().len(), 6);
    overlap[4].payload.insert("view_through".into(), json!(3));
    assert_eq!(branch(&overlap, "a", "e6", &[], &empty).unwrap().len(), 6);
}

#[test]
fn delta_cross_turn_keeps_unchanged_usage_but_checks_the_history() {
    let prefix = "Context:";
    let mut observed = receipt_delta_test_observation("observed", 1);
    observed.usage.reference_count_total = 3;
    observed.usage.recall_count_total = 1;
    let message = |body: &str, usage: usize, extra: &str| Message {
        role: "user".into(),
        content: format!(
            "{prefix}\n(context (inbox (observation (ref @e1) (text {body})) {extra}) \
             (observation-state (state (ref @e1) (usage (reference-count-total {usage}) \
             (recall-count-total 1)))) (kernel (active-principal (id alice))) \
             (evaluation-environment) (evaluate))"
        ),
        name: None,
        tool_calls: None,
        tool_call_id: None,
    };
    let base = message("original", 3, "");
    let next = message("original", 3, "(observation (ref @e2))");
    let state = |m: &Message| context_section_fingerprint(m, prefix, "observation-state").unwrap();
    let seed = prompt_cache_transport_seed(
        "previous".into(),
        &base,
        BTreeSet::from([observed.id.clone()]),
        vec![],
    )
    .with_session_metadata(PromptCacheSessionSeedMetadata {
        session_contract_digest: Some("contract".into()),
        root_turn_id: Some("first".into()),
        context_version: Some(1),
        session_directory_fingerprint: Some("directory".into()),
        observation_state_fingerprint: Some(state(&base)),
        pressure_level: Some("normal".into()),
        seed_max_observation_sequence: Some(1),
    });
    let event = Event::new(
        "seed".into(),
        "runtime".into(),
        TYPE_AGENT_CALL.into(),
        "chat/assistant_call".into(),
        Default::default(),
    );
    let reason =
        |current: &Message, obs: &ContextObservation, retired: &BTreeSet<String>, level: &str| {
            let observations = [obs.clone(), receipt_delta_test_observation("next", 2)];
            let req = SessionDeltaCacheRequest {
                context_id: "c",
                principal_id: Some("test"),
                max_bytes: 65536,
                session_id: "s",
                root_turn_id: "second",
                activation_id: "act",
                event_sequence_upper_bound: 2,
                event_visibility_snapshot: None,
                legacy_contract_digest: "now",
                session_contract_digest: "contract",
                posture: SessionPosture::Chat,
                allow_cross_turn: true,
                allow_bound_turn: true,
                split_state: true,
                context_version: 1,
                session_directory_fingerprint: "directory",
                observation_state_fingerprint: &state(current),
                pressure_level: level,
                mind_source_labels: None,
                retired_observation_ids: retired,
                context_observations: &observations,
                media: &HashMap::new(),
                protocol: ResponseAnnotationProtocol::On,
                current_context_message: current,
                context_message_prefix: prefix,
            };
            Orchestrator::compatible_seed_evaluation(&req, &event, &seed, false).err()
        };
    let compatible =
        |current: &Message, obs: &ContextObservation, retired: &BTreeSet<String>, level: &str| {
            reason(current, obs, retired, level).is_none()
        };
    assert_eq!(
        reason(&next, &observed, &seed.context_observation_ids, "normal"),
        Some(DeltaReason::Retired)
    );
    assert_eq!(
        reason(&next, &observed, &BTreeSet::new(), "critical"),
        Some(DeltaReason::CriticalProjection)
    );
    let check = |current: &Message, obs: &ContextObservation, retired: &BTreeSet<String>| {
        compatible(current, obs, retired, "normal")
    };
    let empty = BTreeSet::new();
    assert!(check(&next, &observed, &empty));
    let with_pressure = |input: &Message, level: &str| {
        let mut view = input.clone();
        view.content = view.content.replace(
            "(kernel ",
            &format!("(kernel (context-pressure (level {level}) (estimated-tokens 88)) "),
        );
        view
    };
    for level in ["notice", "warning"] {
        let view = with_pressure(&next, level);
        assert!(compatible(&view, &observed, &empty, level));
        // Quiet levels are intentionally absent. A warning must be visible.
        assert_eq!(
            compatible(&next, &observed, &empty, level),
            level == "notice"
        );
        assert!(!compatible(
            &view,
            &observed,
            &seed.context_observation_ids,
            level
        ));
        let edited = with_pressure(&message("edited", 3, ""), level);
        assert!(!compatible(&edited, &observed, &empty, level));
    }
    let warning = with_pressure(&next, "warning");
    assert!(!compatible(&warning, &observed, &empty, "notice"));
    for level in ["critical", "unrecognized"] {
        assert!(!compatible(
            &with_pressure(&next, level),
            &observed,
            &empty,
            level
        ));
    }
    assert!(
        !context_observation_supports_delta(&observed),
        "new observations still need a complete state representation"
    );
    assert!(!check(&message("edited", 3, ""), &observed, &empty));
    assert!(!check(&message("original", 4, ""), &observed, &empty));
    let mut other = next.clone();
    other.content = other.content.replace("(id alice)", "(id bob)");
    assert!(!check(&other, &observed, &empty));
    other.content = next
        .content
        .replace("(inbox ", "(inbox (observation (ref @e0)) ");
    assert!(!check(&other, &observed, &empty));
    assert!(!check(&next, &observed, &seed.context_observation_ids));
    let mut changed = observed.clone();
    changed.protected = true;
    assert!(!check(&next, &changed, &empty));
    changed = observed.clone();
    changed.retrievable = false;
    assert!(!check(&next, &changed, &empty));
    changed = observed.clone();
    changed.freshness.latest = Some(false);
    assert!(!check(&next, &changed, &empty));
    changed = observed.clone();
    changed.id = "other".into();
    assert!(!check(&next, &changed, &empty));
}

// Decode the wire description against the original seed, without using
// the encoder's position map. The order and ALL fields must round-trip.
fn expand_thread_rows(seed: &SExpr, scheduler: &SExpr) -> SExpr {
    let rows = |tree: &SExpr| {
        let SExpr::List(items) = tree else {
            panic!("expected list")
        };
        let index = crate::sexpr::find_sub_idx_in_list(items, "threads").unwrap();
        let SExpr::List(rows) = &items[index] else {
            unreachable!()
        };
        rows[1..].to_vec()
    };
    let original = rows(seed);
    let position = |id: &SExpr| {
        original
            .iter()
            .position(|row| row.get_path(&["id"]) == Some(id))
            .unwrap()
    };
    let mut decoded = vec![];
    for item in rows(scheduler) {
        let SExpr::List(parts) = &item else {
            panic!("expected thread")
        };
        if parts[0] == delta_atom("seed-threads") {
            assert!((2..=3).contains(&parts.len()));
            let start = position(&parts[1]);
            let end = position(parts.last().unwrap());
            assert!(start <= end);
            decoded.extend_from_slice(&original[start..=end]);
        } else {
            assert_eq!(parts[0], delta_atom("thread"));
            decoded.push(item);
        }
    }
    let mut full = scheduler.clone();
    *full.get_path_mut(&["threads"]).unwrap() = delta_list("threads", decoded);
    full
}

#[test]
fn delta_scheduler_round_trips_reordering_replacements_and_removals() {
    let scheduler = |ids: &[usize], extra: &str| {
        let rows = ids
            .iter()
            .map(|i| format!("(thread (id t{i}) (phase running) (result row-{i}))"))
            .collect::<Vec<_>>()
            .join(" ");
        crate::sexpr::parse(&format!(
            "(thread-scheduler (threads {rows} {extra}) \
             (thread-groups (group (id g))) (queue (scheduled (id q))))"
        ))
        .unwrap()
    };
    let base = scheduler(&(0..21).collect::<Vec<_>>(), "");
    for ids in [
        (1..20).collect::<Vec<_>>(),
        vec![4, 1, 2, 3, 6, 5],
        vec![8, 9, 11, 12, 0, 1, 18],
        (0..20).rev().collect::<Vec<_>>(),
        vec![3],
    ] {
        let current = scheduler(
            &ids,
            "(thread (id t20) (phase cancelled)) (thread (id new) (phase running))",
        );
        let compressed = compact_thread_scheduler(&base, &current).unwrap();
        assert!(compressed.to_string().len() < current.to_string().len());
        let parsed = crate::sexpr::parse(&compressed.to_string()).unwrap();
        assert_eq!(expand_thread_rows(&base, &parsed), current);
        if ids.len() == 19 {
            assert!(compressed.to_string().contains("(seed-threads t1 t19)"));
            assert!(!compressed.to_string().contains("row-"));
        }
    }
    // No ambiguous references, even if the duplicated rows are identical.
    let duplicate = scheduler(&[1, 1, 2], "");
    assert!(compact_thread_scheduler(&duplicate, &base).is_none());
    assert!(compact_thread_scheduler(&base, &duplicate).is_none());
    assert!(compact_thread_scheduler(&base, &scheduler(&[23], "")).is_none());
    assert!(compact_thread_scheduler(&base, &scheduler(&[], "")).is_none());
    assert!(
        compact_thread_scheduler(&base, &scheduler(&[1], "(thread (phase running))")).is_none()
    );
}

#[test]
fn delta_scheduler_wire_reuses_only_rows_available_in_the_request() {
    let seed = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![ModelTextPart {
                text: "Context:\n(context (kernel) (evaluation-environment) (evaluate))".into(),
                cache_boundary_after: true,
                cache_boundary_candidate_after: false,
            }],
            prompt_cache_key: None,
        },
    )
    .unwrap();
    let entry = |seq, rows: &str| {
        let kernel = crate::sexpr::parse(&format!(
            "(kernel (thread-scheduler (threads {rows}) (thread-groups) (queue)))"
        ))
        .unwrap();
        prompt_cache_turn_entry_delta(
            "r",
            "a",
            seq,
            vec![
                kernel,
                delta_list("evaluation-environment", vec![]),
                delta_list("evaluate", vec![]),
            ],
        )
    };
    let initial = "(thread (id a) (phase running)) (thread (id b) (phase idle))";
    let second = "(thread (id b) (phase idle)) (thread (id a) (phase completed)) (thread (id c) (phase running))";
    let third = "(thread (id a) (phase completed)) (thread (id b) (phase idle)) (thread (id c) (phase cancelled))";
    let entries = [entry(1, initial), entry(2, second), entry(3, third)];
    let encode = |d: &[PromptCacheStructuredDelta]| {
        segmented_model_text(&structured_context_delta_message(&seed, d, None).unwrap())
            .unwrap()
            .parts
    };
    let wire = encode(&entries);
    assert_eq!(wire[..3], encode(&entries[..2]));
    assert!(wire[2]
        .text
        .contains("(prior-thread b) (thread (id a) (phase completed))"));
    assert!(wire[3]
        .text
        .contains("(prior-thread a) (prior-thread b) (thread (id c) (phase cancelled))"));
    assert!(entries[2].text.contains(third));
    let current = split_state_delta_message(&seed, &entries, None, "session-a", None).unwrap();
    let current = segmented_model_text(&current).unwrap();
    assert_eq!(current.parts.len(), 2);
    assert!(!current.parts[1].text.contains("(prior-thread "));
    assert!(current.parts[1].text.contains(third));
    let compact = compact_delta_message(&seed, &entries, None)
        .unwrap()
        .unwrap();
    let compact = segmented_model_text(&compact).unwrap();
    assert_eq!(compact.parts.len(), 2);
    assert!(compact.parts[1].text.contains(third));
    assert!(!compact.parts[1].text.contains("(prior-thread b)"));
}

#[test]
fn delta_scheduler_reuses_unchanged_threads() {
    let mk = |rows: &str| Message {
        role: "user".into(),
        content: format!(
            "Context:\n(context (kernel (thread-scheduler (threads {rows}) \
             (thread-groups) (queue))) (evaluation-environment) (evaluate))"
        ),
        name: None,
        tool_calls: None,
        tool_call_id: None,
    };
    let stable =
        "(thread (id a) (phase idle) (result unique-stable-text)) (thread (id b) (phase idle))";
    let seed = mk(&format!(
        "(thread (id retired)) {stable} (thread (id c) (phase running))"
    ));
    let now = mk(&format!(
        "{stable} (thread (id c) (phase idle)) (thread (id d) (phase running))"
    ));
    let forms = current_evaluation_forms(&seed, &now, "Context:", None, None, None)
        .map(|evaluation| evaluation.forms)
        .unwrap();
    let delta = prompt_cache_turn_entry_delta("r", "act", 8, forms);
    assert!(!delta.text.contains("unique-stable-text"));
    assert!(delta.text.contains("(seed-threads a b)"));
    assert!(delta.text.contains("(thread (id c) (phase idle))"));
    assert!(delta.text.contains("(thread (id d) (phase running))"));
    assert!(!delta.text.contains("retired"));
    let changed = current_evaluation_forms(&seed, &now, "Context:", Some(1), None, None)
        .map(|evaluation| evaluation.forms);
    assert!(
        changed.is_none(),
        "a missing inbox cannot verify a cross-turn seed"
    );
}

#[test]
fn delta_state_always_targets_the_seed_and_keeps_whole_single_child_sections() {
    let prefix = "Context:";
    let make = |tokens: usize, wake: &str, extra: &str| {
        let text = format!(
            "(context (protocol (version 2)) (evaluation-profile none) (inbox) (observation-state) (mind) (session-directory (session (id s) (active-activations {wake}))) (kernel (active-principal (id p)) (context-pressure (estimated-tokens {tokens})) (wake {wake}) {extra}) (evaluation-environment (local-time (current {wake}))) (evaluate (thread {wake})))"
        );
        Message {
            role: "user".into(),
            content: format!("{prefix}\n{text}"),
            name: None,
            tool_calls: None,
            tool_call_id: None,
        }
    };
    let seed = make(100, "a", "");
    let step = make(200, "b", "(thread-scheduler (current b))");
    let current = |base: &Message, view: &Message| {
        current_evaluation_forms(base, view, prefix, None, None, None)
            .map(|evaluation| evaluation.forms)
            .map(|forms| prompt_cache_turn_entry_delta("root", "act", 1, forms))
    };
    let changed = current(&seed, &step).unwrap();
    assert!(changed.is_valid_cached_form());
    assert!(changed
        .text
        .contains("(context-pressure (estimated-tokens 200))"));
    assert!(changed.text.contains("(wake b)"));
    assert!(changed.text.contains("(thread-scheduler (current b))"));
    assert!(changed
        .text
        .contains("(session-directory (session (id s) (active-activations b)))"));
    assert!(changed.text.contains("(evaluate (thread b))"));
    let reset = current(&seed, &make(300, "a", "")).unwrap();
    assert!(reset.text.contains("(estimated-tokens 300)"));
    assert!(!reset.text.contains("(wake "));
    assert!(!reset.text.contains("(thread-scheduler "));
    assert!(!reset.text.contains("(session-directory "));
    assert!(
        current(&step, &seed).is_none(),
        "removed seed field must rebase"
    );
    let live = make(100, "a", "(thread-scheduler (threads (thread (id t))) (thread-groups) (queue)) (objectives (objective (id q))) (work-assignments (assignment (id w)))");
    let settled = current(&live, &seed).unwrap();
    for cleared in [
        "(thread-scheduler (threads) (thread-groups) (queue))",
        "(objectives)",
        "(work-assignments)",
    ] {
        assert!(settled.text.contains(cleared));
    }
    assert!(!settled.text.contains("(id "));
    let busy = make(100, "a", "(concurrent-activations (activation (id peer)))");
    let cleared = current(&busy, &seed).unwrap();
    assert!(cleared.is_valid_cached_form());
    assert!(cleared.text.contains("(concurrent-activations)"));
    assert!(!cleared.text.contains("peer"));
    assert!(current(&seed, &busy).unwrap().text.contains("(id peer)"));
    let mut other = step.clone();
    other.content = other.content.replace("(id p)", "(id another)");
    assert!(current(&seed, &other).is_none());
    let mut damaged = changed;
    damaged.text = "(context-delta (operation set-active-evaluation))".into();
    assert!(!damaged.is_valid_cached_form());
    damaged.text = "(incomplete".into();
    assert!(!damaged.is_valid_cached_form());
}

#[test]
fn delta_pressure_patch_reconstructs_current_fields_and_keeps_wire_boundaries() {
    use crate::session_io::response::ReturnBinding;
    let prefix = "Runtime Context";
    let body = format!(
        r#"(context (protocol (version 2)) (evaluation-profile none)
         (inbox (observation (ref @e1) (text "(evaluate (thread quoted))")))
         (observation-state) (mind (frame (id a) (body "{}")))
         (session-directory (session (id other) (title peer))
           (session (id s) (status live) (last-activity old) (active-activations a b)))
         (kernel (active-session s) (active-principal (id p)) (context-pressure (level notice)))
         (evaluation-environment (local-time (current old)))
         (evaluate (activation a) (thread t) (mode work) (root-input @e1)
           (identity-boundary p) (tool-gate unchanged) (instruction "{}")))"#,
        "记忆".repeat(5600),
        "rule ".repeat(64),
    );
    let binding = ReturnBinding::new("t", 1, "call", true);
    let build = |source: &str| {
        compose_segmented_context_message(
            prefix,
            source,
            EvaluationContextOverlay {
                return_binding: Some(&binding),
                ..Default::default()
            },
        )
        .unwrap()
    };
    let seed = build(&body);
    let current = body
        .replace("old", "now")
        .replace("(thread t)", "(thread t2)")
        .replace("(activation a)", "(activation c)")
        .replace("active-activations a b", "active-activations c")
        .replace("(root-input @e1)", "(root-input @e2)");
    let receipt = ModelTextPart {
        text: "\n(current-response-annotations (source (ref @e1)))".into(),
        cache_boundary_after: false,
        cache_boundary_candidate_after: false,
    };
    let encode = |view: &str| {
        let view =
            current_evaluation_forms(&seed, &build(view), prefix, Some(1), None, None).unwrap();
        let step = prompt_cache_turn_entry_delta("r", "c", 2, view.forms);
        let mut added = step.clone();
        added.kind = PromptCacheDeltaKind::Observation;
        added.text = "(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e2))))".into();
        let history = [added, step.clone()];
        let emit = |patch: Option<&PromptCacheStructuredDelta>| {
            split_state_delta_message(&seed, &history, Some(&receipt), "scope", patch).unwrap()
        };
        let wire = emit(None);
        let compact = view
            .patch
            .and_then(|patch| compact_split_evaluation(patch, &step))
            .map(|d| emit(Some(&d)));
        assert!(step.is_valid_cached_form());
        (wire, compact)
    };
    let (wire, patched) = encode(&current);
    let compact = patched.unwrap();
    let before = segmented_model_text(&wire).unwrap();
    let after = segmented_model_text(&compact).unwrap();
    assert!(before.has_split_seed() && after.has_split_seed());
    assert_eq!(after.prompt_cache_key, before.prompt_cache_key);
    assert_eq!(before.parts.len(), 5);
    assert_eq!(&before.parts[..3], &after.parts[..3]);
    assert_eq!(after.parts[4], receipt);
    let mut base = crate::sexpr::parse(&body).unwrap();
    let expected = crate::sexpr::parse(&current).unwrap();
    let step = crate::sexpr::parse(after.parts[3].text.trim()).unwrap();
    // Independently reconstruct the original Session row and Evaluate form.
    let SExpr::List(ref mut entries) = base.get_path_mut(&["session-directory"]).unwrap() else {
        panic!()
    };
    for k in ["id", "last-activity", "active-activations"] {
        entries[2]
            .set_path(&[k], step.get_path(&["patch-session", k]).unwrap().clone())
            .unwrap();
    }
    for k in ["activation", "thread", "root-input"] {
        base.set_path(
            &["evaluate", k],
            step.get_path(&["patch-evaluate", k]).unwrap().clone(),
        )
        .unwrap();
    }
    for k in ["evaluate", "session-directory"] {
        assert_eq!(base.get_path(&[k]), expected.get_path(&[k]));
    }
    assert!(!after.parts[3].text.contains("(context-pressure "));
    assert!(after.parts[3].text.contains("(current now)"));
    let mut next = binding.clone();
    next.annotation_observation_refs = vec!["@e2".into()];
    let rebound = replace_context_return_binding(&compact, prefix, &next).unwrap();
    let retry = segmented_model_text(&rebound).unwrap();
    assert_eq!(&retry.parts[..3], &before.parts[..3]);
    assert!(retry.parts[3]
        .text
        .contains("(annotation_observation_refs @e2)"));
    assert!(retry.parts[3].text.contains("(patch-evaluate "));
    assert_eq!(retry.parts[4], receipt);
    for (from, to) in [
        ("(title peer)", "(title changed)"),
        ("(id other)", "(id s)"),
        ("(id s)", "(id different)"),
        ("(status live)", "(status closed)"),
        ("(last-activity now)", ""),
        ("(active-activations c)", ""),
        ("(mode work)", "(mode chat)"),
        ("(identity-boundary p)", "(identity-boundary q)"),
        ("(tool-gate unchanged)", "(tool-gate changed)"),
        ("(thread t2)", "(thread t2) (thread dup)"),
        ("(root-input @e2)", ""),
        ("(activation c) (thread t2)", "(thread t2) (activation c)"),
    ] {
        assert!(
            encode(&current.replace(from, to)).1.is_none(),
            "unexpected patch for {from}"
        );
    }
    assert!(encode(&body).1.is_none());
}

#[test]
fn delta_seed_prefers_the_larger_section_and_keeps_its_layout_across_appends() {
    let prefix = "Runtime Context";
    let make = |observation: &str, frame: &str, state: &str| {
        let body = format!(
            r#"(context (protocol (version 2)) (evaluation-profile none)
            (inbox (observation (ref @e1) (text "{observation}"))
                   (observation (ref @e2) (text "tail")))
            (observation-state (state (ref @e1) (note "{state}")))
            (mind (frame (id a) (body "{frame}")) (relations))
            (session-directory) (kernel (active-principal (id p)))
            (evaluation-environment) (evaluate (thread t)))"#
        );
        compose_segmented_context_message(prefix, &body, EvaluationContextOverlay::default())
            .unwrap()
    };
    let split = |seed: &crate::llm::Message, deltas: &[PromptCacheStructuredDelta]| {
        let wire = split_state_delta_message(seed, deltas, None, "session-a", None).unwrap();
        segmented_model_text(&wire).unwrap()
    };
    // Both sections exceed one stride. A large observation-state must not
    // be charged to Mind, even if its text contains section-like syntax.
    let inbox = "证据".repeat(12000);
    let mind = "m".repeat(40000);
    let state = "(mind (frame))".repeat(4000);
    let seed = make(&inbox, &mind, &state);
    let initial = split(&seed, &[]);
    assert!(initial.has_split_seed() && !initial.mind_prefix);
    assert_eq!(initial.visible_text(), model_visible_message_text(&seed));
    let revised = split(&make(&inbox, &format!("{mind} revised"), "new"), &[]);
    assert_eq!(initial.parts[0], revised.parts[0]);
    assert!(initial.parts[0].text.contains(&inbox));
    assert!(!initial.parts[0].text.contains(&mind));
    assert_ne!(initial.parts.last(), revised.parts.last());

    // Crossing the size ratio in a Delta cannot move a published prefix.
    let mut append = prompt_cache_turn_entry_delta("r", "act", 2, vec![]);
    append.kind = PromptCacheDeltaKind::MindAppend;
    append.text = format!(
        "(context-delta (operation append-mind) (from-version 1) (to-version 2) (frame (id b) (body {mind})))"
    );
    let continued = split(&seed, &[append]);
    assert!(!continued.mind_prefix);
    assert!(continued.parts.starts_with(&initial.parts));
    assert_eq!(continued.prompt_cache_key, initial.prompt_cache_key);

    let rebuilt = split(&make(&inbox, &mind.repeat(2), ""), &[]);
    assert!(rebuilt.mind_prefix);
    assert!(rebuilt.parts[0].text.contains(&mind));
    assert!(!rebuilt.parts[0].text.contains(&inbox));
    assert_eq!(rebuilt.prompt_cache_key, initial.prompt_cache_key);

    // An oversized, otherwise eligible candidate cannot be sent. Rebuild
    // the page solely from live content, holding its physical order across
    // the crossover in either direction, but only during maintenance.
    let page = |current: &crate::llm::Message, prior| {
        let wire = split_maintenance_message(current, None, "session-a", prior).unwrap();
        segmented_model_text(&wire).unwrap()
    };
    let large = make(&inbox.repeat(2), &mind.repeat(2), "new");
    assert!(!page(&large, None).mind_prefix);
    let kept = page(&large, Some(rebuilt.mind_prefix));
    assert_eq!(kept.parts[0], rebuilt.parts[0]);
    assert_eq!(kept.prompt_cache_key, rebuilt.prompt_cache_key);
    assert!(kept.visible_text().contains(&inbox.repeat(2)));
    let changed = make(&inbox, &mind.repeat(2), "new");
    let pinned = page(&changed, Some(initial.mind_prefix));
    assert!(!pinned.mind_prefix);
    assert_eq!(pinned.parts[0], initial.parts[0]);
    assert_eq!(pinned.visible_text(), model_visible_message_text(&changed));
    let retired = make("current", "new frame", "");
    let current = page(&retired, Some(true));
    assert!(!current.mind_prefix);
    assert_eq!(current.visible_text(), model_visible_message_text(&retired));
}

#[test]
fn delta_long_mind_reuses_whole_frames_and_rebinds_only_the_current_return() {
    use crate::session_io::response::ReturnBinding;
    let prefix = "Runtime Context";
    let make = |observation: &str, note: &str, last: &str| {
        let body = "历史资料 (mind) 🔍 ".repeat(1600);
        let text = format!(
            r#"(context (protocol (version 2)) (evaluation-profile none)
            (inbox (observation (ref @e1) (text "{observation}")))
            (observation-state (state (ref @e1) (protected true)))
            (mind (frame (id first) (body "{body}{note}")) (frame (id last) (body "{last}"))
            (relations (relation (subject last) (type supports) (object first))))
            (session-directory) (kernel (active-principal (id p)))
            (evaluation-environment (local-time (current now))) (evaluate (thread t1)))"#
        );
        let binding = ReturnBinding::new("t1", 1, "eval-1", true);
        compose_segmented_context_message(
            prefix,
            &text,
            EvaluationContextOverlay {
                return_binding: Some(&binding),
                ..Default::default()
            },
        )
        .unwrap()
    };
    let a = make("old (mind (frame (id injected)))", "original", "tail1");
    let b = make("current", "original", "tail2");
    let c = make("current", "revised", "tail2");
    let split = |message| split_state_delta_message(message, &[], None, "session-a", None).unwrap();
    let wire = |message| segmented_model_text(&split(message)).unwrap();
    let first = wire(&a);
    let rebuilt = wire(&b);
    assert!(first.has_split_seed() && first.mind_prefix && rebuilt.mind_prefix);
    assert_eq!(first.parts.len(), 2);
    assert_eq!(first.parts[0], rebuilt.parts[0]);
    assert_ne!(first.parts[0], wire(&c).parts[0]);
    assert!(!first.parts[0].text.contains("injected"));
    assert!(rebuilt.parts[1].text.contains("tail2"));
    assert!(!rebuilt.visible_text().contains("tail1"));
    assert!(!rebuilt.visible_text().contains("injected"));
    assert_eq!(first.prompt_cache_key, rebuilt.prompt_cache_key);

    let parse =
        |text: &str| crate::sexpr::parse(text.strip_prefix("Runtime Context\n").unwrap()).unwrap();
    let exact = parse(&model_visible_message_text(&b));
    let physical = parse(&rebuilt.visible_text());
    for name in [
        "protocol",
        "evaluation-profile",
        "mind",
        "inbox",
        "observation-state",
        "session-directory",
        "kernel",
        "evaluation-environment",
        "evaluate",
    ] {
        assert_eq!(
            exact.get_path(&[name]),
            physical.get_path(&[name]),
            "{name}"
        );
    }
    let unchanged = structured_context_delta_message(&b, &[], None).unwrap();
    assert_eq!(
        model_visible_message_text(&unchanged),
        model_visible_message_text(&b)
    );

    let mut binding = ReturnBinding::new("t1", 1, "eval-1", true);
    binding.annotation_observation_refs = vec!["@e10".into(), "@e11".into()];
    let rebound = replace_context_return_binding(&split(&b), prefix, &binding).unwrap();
    assert_eq!(
        rebound.name.as_deref(),
        Some(crate::llm::MODEL_DELTA_TAIL_NAME)
    );
    let rebound = segmented_model_text(&rebound).unwrap();
    assert_eq!(rebound.parts[0], rebuilt.parts[0]);
    assert!(rebound.parts[1]
        .text
        .contains("(annotation_observation_refs @e10 @e11)"));
    assert_eq!(
        parse(&rebound.visible_text()).get_path(&["mind"]),
        exact.get_path(&["mind"])
    );

    let forms = current_evaluation_forms(&b, &b, prefix, None, None, None)
        .unwrap()
        .forms;
    let step = prompt_cache_turn_entry_delta("r", "act2", 3, forms);
    let current = split_state_delta_message(&b, &[step], None, "session-a", None).unwrap();
    let rebound = replace_context_return_binding(&current, prefix, &binding).unwrap();
    let after = segmented_model_text(&rebound).unwrap();
    assert!(after.parts.starts_with(&rebuilt.parts));
    assert_eq!(after.parts.len(), 3);
    assert!(after.parts[2]
        .text
        .contains("(annotation_observation_refs @e10 @e11)"));
}

#[test]
fn replace_context_return_binding_updates_turn_entry_delta_and_preserves_block_zero() {
    use crate::session_io::response::ReturnBinding;
    let prefix = "The Runtime provides the current Context Encoding below.";
    let base = "(context (protocol (version 2)) (evaluation-profile none) (inbox) (observation-state) (mind) (session-directory) (kernel) (evaluation-environment (local-time (current \"2026-01-01T00:00:00Z\"))) (evaluate (thread t1) (root-input @e1)))";
    let mut binding = ReturnBinding::new("t1", 1, "eval-1", true);
    let seed = compose_segmented_context_message(
        prefix,
        base,
        EvaluationContextOverlay {
            return_binding: Some(&binding),
            ..Default::default()
        },
    )
    .unwrap();
    let forms = current_evaluation_forms(&seed, &seed, prefix, None, None, None)
        .map(|evaluation| evaluation.forms)
        .unwrap();
    let turn_entry = prompt_cache_turn_entry_delta("root-2", "act-2", 5, forms);
    let tail = ModelTextPart {
        text:"\n(current-response-annotations (source (ref @e1) (response-annotation-receipt (state accepted))))".into(),
        cache_boundary_after:false,cache_boundary_candidate_after:false,
    };
    let split = split_state_delta_message(
        &seed,
        std::slice::from_ref(&turn_entry),
        Some(&tail),
        "session-a",
        None,
    )
    .unwrap();
    let combined = structured_context_delta_message(&seed, &[turn_entry], Some(&tail)).unwrap();
    let before = segmented_model_text(&combined).unwrap();

    binding.annotation_observation_refs = vec!["@e10".into(), "@e11".into()];
    let updated = replace_context_return_binding(&combined, prefix, &binding).unwrap();
    let after = segmented_model_text(&updated).unwrap();
    assert_eq!(after.parts.len(), before.parts.len());
    assert_eq!(
        after.parts[0], before.parts[0],
        "Block 0 must remain untouched"
    );
    assert!(after.parts[1]
        .text
        .contains("(annotation_observation_refs @e10 @e11)"));

    binding.annotation_observation_refs.push("@e12".into());
    let retry = replace_context_return_binding(&updated, prefix, &binding).unwrap();
    let retry_parts = segmented_model_text(&retry).unwrap();
    assert_eq!(retry_parts.parts.len(), 3);
    assert_eq!(retry_parts.parts[2], tail);
    assert_eq!(retry_parts.parts[0], before.parts[0]);
    assert!(retry_parts.parts[1].text.contains("@e12"));
    let rebound = replace_context_return_binding(&split, prefix, &binding).unwrap();
    assert_eq!(
        rebound.name.as_deref(),
        Some(crate::llm::MODEL_DELTA_TAIL_NAME)
    );
    let rebound = segmented_model_text(&rebound).unwrap();
    assert_eq!(rebound.parts[0], before.parts[0]);
    assert_eq!(rebound.parts[1].text, retry_parts.parts[1].text);
    assert!(!rebound.parts[1].cache_boundary_after);
    assert_eq!(rebound.parts[2], tail);
}

#[test]
fn structured_delta_deduplicates_format_definitions_across_seed_and_deltas() {
    let prefix = "The Runtime provides the current Context Encoding below.";
    let chat_binding = crate::session_io::FormatBinding {
        format: crate::session_io::OutputFormat {
            id: "morphz.chat".into(),
            version: "1".into(),
            encoding: "utf8".into(),
            schema_hash: None,
            contract_hash: None,
        },
        validation: "registered".into(),
        schema_validation: "none".into(),
        definition: Some(crate::session_io::Descriptor {
            id: "morphz.chat".into(),
            version: "1".into(),
            encodings: vec!["utf8".into()],
            schema: None,
            contract: Some("Chat text format".into()),
            publisher: "morphz".into(),
            required_visible_paths: Vec::new(),
            resource_paths: Vec::new(),
        }),
    };
    let chat_ref = crate::session_io::hash(&chat_binding);
    let custom_binding = crate::session_io::FormatBinding {
        format: crate::session_io::OutputFormat {
            id: "acme.ticket".into(),
            version: "1".into(),
            encoding: "json".into(),
            schema_hash: None,
            contract_hash: None,
        },
        validation: "registered".into(),
        schema_validation: "json_schema".into(),
        definition: Some(crate::session_io::Descriptor {
            id: "acme.ticket".into(),
            version: "1".into(),
            encodings: vec!["json".into()],
            schema: Some(json!({"type": "object", "properties": {"id": {"type": "string"}}})),
            contract: Some("Acme ticket schema".into()),
            publisher: "acme".into(),
            required_visible_paths: Vec::new(),
            resource_paths: Vec::new(),
        }),
    };
    let custom_ref = crate::session_io::hash(&custom_binding);

    let seed_obs = ContextObservation {
        io_format_binding: Some(chat_binding.clone()),
        ..receipt_delta_test_observation("seed-user", 1)
    };
    let seed_defs =
        crate::orchestrator::context::render_session_io_definitions(&[seed_obs]).unwrap();
    let base_context = format!(
        "(context (protocol (version 2)) (evaluation-profile none) (inbox) (observation-state) (mind) (session-directory) (kernel) {seed_defs} (evaluation-environment (local-time (current \"2026-01-01T00:00:00Z\"))) (evaluate (thread t1) (root-input @e1)))"
    );
    let seed_msg = compose_segmented_context_message(
        prefix,
        &base_context,
        EvaluationContextOverlay {
            posture: SessionPosture::Work,
            ..Default::default()
        },
    )
    .unwrap();

    // 1. Seed already contains morphz.chat, so subsequent Work delta with morphz.chat must omit it.
    let mut known_refs = extract_known_format_definition_refs(&seed_msg, prefix, &[]);
    assert!(known_refs.contains(&chat_ref));
    let chat_obs = ContextObservation {
        io_format_binding: Some(chat_binding.clone()),
        ..receipt_delta_test_observation("obs-chat-2", 2)
    };
    let delta_chat =
        prompt_cache_observation_delta(&chat_obs, &mut known_refs, false, &Default::default())
            .unwrap();
    assert!(
        !delta_chat.text.contains("application-format-definitions"),
        "already-emitted morphz.chat format must not repeat in Work delta: {}",
        delta_chat.text
    );

    // 2. Chat posture also omits morphz.chat even when starting from an empty known_refs set.
    let mut chat_known = BTreeSet::new();
    let delta_in_chat_posture =
        prompt_cache_observation_delta(&chat_obs, &mut chat_known, true, &Default::default())
            .unwrap();
    assert!(
        !delta_in_chat_posture
            .text
            .contains("application-format-definitions"),
        "Chat posture delta must omit default morphz.chat definitions"
    );

    // 3. A newly introduced custom format is emitted once on first appearance, then deduplicated.
    let custom_obs_1 = ContextObservation {
        io_format_binding: Some(custom_binding.clone()),
        ..receipt_delta_test_observation("obs-custom-3", 3)
    };
    let custom_obs_2 = ContextObservation {
        io_format_binding: Some(custom_binding),
        ..receipt_delta_test_observation("obs-custom-4", 4)
    };
    let delta_custom_first =
        prompt_cache_observation_delta(&custom_obs_1, &mut known_refs, true, &Default::default())
            .unwrap();
    assert!(
        delta_custom_first
            .text
            .contains("application-format-definitions")
            && delta_custom_first.text.contains(&custom_ref),
        "new custom format must be emitted on first appearance"
    );
    let delta_custom_second =
        prompt_cache_observation_delta(&custom_obs_2, &mut known_refs, true, &Default::default())
            .unwrap();
    assert!(
        !delta_custom_second
            .text
            .contains("application-format-definitions"),
        "custom format emitted in an earlier delta must not repeat: {}",
        delta_custom_second.text
    );
}

#[test]
fn delta_refresh_limits_background_continuations_and_first_peer_use() {
    use crate::orchestrator::context::{BackgroundTaskView, ConcurrentActivationView};
    let mut job: BackgroundTaskView = serde_json::from_value(json!({
        "task_id":"task","session_id":"here","root_turn_id":"root","status":"running",
        "command_preview":"","elapsed_secs":0,"last_output_age_secs":0
    }))
    .unwrap();
    let mut peer: ConcurrentActivationView = serde_json::from_value(json!({
        "session_id":"here","root_turn_id":"other","thread_id":"other","thread_kind":"execution",
        "status":"working","activation_id":"peer","root_preview":"","pending_tools":["read"]
    }))
    .unwrap();
    let check =
        |ordinary, split, jobs: &[BackgroundTaskView], peers: &[ConcurrentActivationView]| {
            seed_turn_permissions(
                ordinary,
                split,
                "here",
                "root",
                &["here".into(), "shared".into()],
                jobs,
                peers,
            )
        };
    assert_eq!(
        check(true, true, &[], std::slice::from_ref(&peer)),
        (true, true)
    );
    assert_eq!(
        check(false, true, &[], std::slice::from_ref(&peer)),
        (false, false)
    );
    assert_eq!(
        check(true, false, &[], std::slice::from_ref(&peer)),
        (false, true)
    );
    peer.session_id = "unrelated".into();
    assert_eq!(
        check(true, true, &[], std::slice::from_ref(&peer)),
        (false, true)
    );
    peer.session_id = "shared".into();
    job.session_id = "shared".into();
    job.root_turn_id = Some("peer-job".into());
    let peers = std::slice::from_ref(&peer);
    let jobs = std::slice::from_ref(&job);
    assert_eq!(check(true, true, &[], peers), (true, true));
    assert_eq!(check(true, true, jobs, peers), (true, true));
    assert_eq!(check(true, false, jobs, peers), (false, false));
    assert_eq!(check(true, false, &[], peers), (false, true));
    assert_eq!(check(false, true, jobs, peers), (false, false));
    job.session_id = "unrelated".into();
    assert_eq!(
        check(true, true, std::slice::from_ref(&job), peers),
        (false, false)
    );
    job.session_id = "here".into();
    job.root_turn_id = Some("root".into());
    peer.root_turn_id = "root".into();
    assert_eq!(
        check(true, true, &[], std::slice::from_ref(&peer)),
        (false, true)
    );
    peer.root_turn_id = "other".into();
    peer.session_id = "here".into();
    peer.thread_kind = "delivery".into();
    assert_eq!(check(true, true, &[], &[peer]), (false, true));
    assert_eq!(
        check(true, true, std::slice::from_ref(&job), &[]),
        (false, true)
    );
    assert_eq!(
        check(true, false, std::slice::from_ref(&job), &[]),
        (false, false)
    );
    // An identified peer's work is read-only in the replaceable tail.
    // Neither legacy state nor work without an owner gets this exemption.
    job.root_turn_id = Some("other".into());
    assert_eq!(
        check(true, true, std::slice::from_ref(&job), &[]),
        (true, true)
    );
    assert_eq!(
        check(true, false, std::slice::from_ref(&job), &[]),
        (false, false)
    );
    job.root_turn_id = Some(String::new());
    assert_eq!(
        check(true, true, std::slice::from_ref(&job), &[]),
        (false, false)
    );
    job.root_turn_id = None;
    assert_eq!(check(true, true, &[job], &[]), (false, false));
}

#[test]
fn delta_refresh_checks_identity_order_authority_and_actual_late_output() {
    let msg = |rows: &str, dir: &str, jobs: &str| {
        Message{
        role:"user".into(),
        content:format!("Context:\n(context (inbox {rows}) (observation-state) (session-directory {dir}) (kernel (active-session s) {jobs}) (evaluation-environment) (evaluate))"),
        name:None,tool_calls:None,tool_call_id:None,
    }
    };
    let active = "(session (id s) (principals me) (projection full))";
    let peer = "(session (id s2) (principals me) (projection full) (last-activity today) (active-objectives a b c))";
    let added = "(session (id s3) (principals me) (projection full))";
    let new_dir = format!("{added} {peer} {active}").replace("today", "now");
    let first = "(observation (ref @e1) (text keep))";
    let last = "(observation (ref @e8))";
    let chat = "(observation (ref @e5)) (observation (ref @e6))";
    let rows = format!("{first} (observation (ref @e3)) {chat} {last}");
    let mut obs = [1, 3, 5, 6, 8].map(|n| receipt_delta_test_observation(&format!("ev{n}"), n));
    for (i, kind) in [(2, "chat/user_message"), (3, "chat/reply")] {
        obs[i].topic = kind.into();
        obs[i].session_id = Some("s2".into());
    }
    let output = PromptCacheStructuredDelta {
        kind: PromptCacheDeltaKind::ToolOutput,
        observation_id: obs[1].id.clone(),
        source_sequence: 3,
        covered_assistant_call_id: None,
        source_observation_id: None,
        text: format!(
            "(context-delta (operation append-inbox-observation) (inbox-append {}))",
            crate::orchestrator::context::render_context_delta_observation(&obs[1])
        ),
    };
    let base = msg(
        &format!("{first} {last}"),
        &format!("{active} {peer}"),
        "(background-tasks (task old))",
    );
    let seed = prompt_cache_transport_seed(
        "old".into(),
        &base,
        BTreeSet::from(["ev1".into(), "ev8".into()]),
        vec![output.clone()],
    )
    .with_session_metadata(PromptCacheSessionSeedMetadata {
        session_contract_digest: Some("contract".into()),
        root_turn_id: Some("before".into()),
        context_version: Some(1),
        session_directory_fingerprint: Some("old".into()),
        observation_state_fingerprint: Some("same".into()),
        pressure_level: Some("normal".into()),
        seed_max_observation_sequence: Some(8),
    });
    let event = Event::new(
        "seed".into(),
        "runtime".into(),
        TYPE_AGENT_CALL.into(),
        "chat/assistant_call".into(),
        Default::default(),
    );
    let check = |rows: &str, dir: &str, observations: &[ContextObservation], split_state: bool| {
        let req = SessionDeltaCacheRequest {
            context_id: "c",
            principal_id: Some("me"),
            max_bytes: 65536,
            session_id: "s",
            root_turn_id: "after",
            activation_id: "act",
            event_sequence_upper_bound: 9,
            event_visibility_snapshot: None,
            legacy_contract_digest: "now",
            session_contract_digest: "contract",
            posture: SessionPosture::Chat,
            allow_cross_turn: true,
            allow_bound_turn: true,
            split_state,
            context_version: 1,
            session_directory_fingerprint: "new",
            observation_state_fingerprint: "same",
            pressure_level: "normal",
            mind_source_labels: None,
            retired_observation_ids: &BTreeSet::new(),
            context_observations: observations,
            media: &HashMap::new(),
            protocol: ResponseAnnotationProtocol::On,
            current_context_message: &msg(rows, dir, ""),
            context_message_prefix: "Context:",
        };
        Orchestrator::compatible_seed_evaluation(&req, &event, &seed, false).map(|(_, e)| e)
    };
    let canonical = format!("{first} {last}");
    // Another session's objective update can reorder its IDs by recency.
    // Keep the seed, but expose the latest ordering in the replacement tail.
    let reordered = format!("{active} {peer}").replace("a b c", "c a b");
    let refreshed = check(&canonical, &reordered, &obs, true).unwrap();
    assert!(refreshed.refreshed_directory);
    assert!(refreshed
        .forms
        .iter()
        .any(|f| f.to_string() == format!("(session-directory {reordered})")));
    assert!(check(&canonical, &reordered, &obs, false).is_err());
    let evaluation = check(&canonical, &new_dir, &obs, true).unwrap();
    assert!(evaluation.refreshed_directory);
    // A historical evaluation may be the *only* item naming a short-lived
    // peer. Ordinary transports must not preserve it after a policy change.
    let historical = prompt_cache_turn_entry_delta("r", "act", 8, evaluation.forms.clone());
    assert!(historical.valid_in_visibility(evaluation.visibility.as_ref()));
    let original = current_evaluation_forms(&base, &base, "Context:", None, None, None).unwrap();
    assert!(!historical.valid_in_visibility(original.visibility.as_ref()));
    // Even the same root with no change to its observation list must rebase
    // when a metadata-only reference to a now private sibling would survive.
    for changed in [
        active.to_string(),
        format!("{active} {}", peer.replace("full", "metadata-only")),
        format!("{active} {}", peer.replace("me)", "other)")),
    ] {
        let current = msg(&canonical, &changed, "");
        let same_root =
            current_evaluation_forms(&base, &current, "Context:", None, None, None).unwrap();
        assert!(same_root.visibility.is_none());
    }
    assert!(evaluation
        .forms
        .iter()
        .any(|f| f.to_string() == format!("(session-directory {new_dir})")));
    assert!(evaluation
        .forms
        .iter()
        .any(|f| f.to_string().contains("(background-tasks)")));
    assert!(check(&canonical, &new_dir, &obs, false).is_err());
    for dir in [
        format!("{active} {added}"),
        new_dir.replace("full", "metadata-only"),
        new_dir.replace("me)", "other)"),
        format!("{new_dir} {active}"),
        new_dir.replace("(id s2)", "(id s2) (future-authority new)"),
        reordered.replace("c a b", "c a b d"),
        reordered.replace("c a b", "c a"),
        reordered.replace("c a b", "c a d"),
        reordered.replace("c a b", "c a b b"),
        reordered.replace("c a b", "c (a) b"),
        reordered.replace("(principals me)", "(principals other)"),
    ] {
        assert!(matches!(
            check(&canonical, &dir, &obs, true),
            Err(DeltaReason::DirectoryChanged)
        ));
    }
    let mut blocks = vec![output];
    for item in &obs[2..4] {
        blocks.push(
            prompt_cache_observation_delta(
                item,
                &mut BTreeSet::new(),
                false,
                &MindAdditions::default(),
            )
            .unwrap(),
        );
    }
    let visible = obs
        .iter()
        .map(|o| (o.id.as_str(), o))
        .collect::<HashMap<_, _>>();
    let place = |deltas: &[PromptCacheStructuredDelta]| {
        let mut eval = check(&rows, &new_dir, &obs, true).unwrap();
        eval.late
            .finish(deltas, &visible, &mut eval.forms)
            .then(|| {
                eval.forms
                    .into_iter()
                    .map(|f| f.to_string())
                    .collect::<String>()
            })
    };
    assert!(place(&blocks).unwrap().contains("(before @e8 @e3 @e5 @e6)"));
    assert!(place(&blocks[1..]).is_none());
    let mut suffix = blocks[1..].to_vec();
    suffix.reverse();
    let mut order = Vec::new();
    assert!(LateInbox::default().finish(&suffix, &visible, &mut order));
    assert!(order[0].to_string().ends_with("@e5 @e6)"));
    suffix[0].source_sequence = 5;
    assert!(!LateInbox::default().finish(&suffix, &visible, &mut Vec::new()));

    let mut invalid = blocks.clone();
    invalid[0].text = invalid[0].text.replace("KEEP_REAL_OUTPUT", "changed");
    assert!(place(&invalid).is_none());
    blocks.push(blocks[0].clone());
    assert!(place(&blocks).is_none());
    for changed in [
        rows.replace("keep", "edited"),
        rows.replace("@e5", "@e4"),
        rows.replace("@e6", "@e5"),
        rows.replace(last, ""),
        format!("{last} {first}"),
    ] {
        assert!(check(&changed, &new_dir, &obs, true).is_err());
    }
    let mut blocked = obs.clone();
    blocked[3].protected = true;
    assert!(check(&rows, &new_dir, &blocked, true).is_err());
    assert!(check(&rows, &new_dir, &obs[..3], true).is_err());
}

#[test]
fn delta_volatile_state_only_inherits_exact_seed_fields_and_keeps_the_live_binding() {
    let message = |id: &str, principal: &str, model: &str| Message {
        role: "user".into(),
        name: None,
        tool_calls: None,
        tool_call_id: None,
        content: format!(
            "Context:\n(context (inbox) (observation-state)
            (session-directory (session (id s) (last-activity {id}) (active-activations {id})))
            (kernel (active-session s) (current-activation (id {id}) (principal {principal})
            (root-turn message-with-a-stable-root-id) (trigger {id}) (signal-batch (signal {id}))
            (supervision (kind runtime)) (model m)))
            (evaluation-environment (model-selection (default {model}) (active-route {model}))
             (local-time (current {id})) (session-io-return (delivery_id {id})))
            (evaluate (activation {id}) (thread t) (root-input @e1) (instructions {})))",
            "keep".repeat(100)
        ),
    };
    let base = message("old", "alice", "m");
    let make = |current: &Message| {
        let view =
            current_evaluation_forms(&base, current, "Context:", Some(0), None, None).unwrap();
        let step = prompt_cache_turn_entry_delta("root", "new", 2, view.forms);
        let encoded = compact_split_evaluation(view.patch.unwrap(), &step).unwrap();
        assert!(
            step.text.contains("(current-activation ")
                && step.text.contains("(model-selection (default ")
        );
        assert!(encoded.text.contains("(local-time (current new))"));
        assert!(encoded
            .text
            .contains("(session-io-return (delivery_id new))"));
        crate::sexpr::parse(&encoded.text).unwrap()
    };
    let next = message("new", "alice", "m");
    let short = make(&next);
    let mut restored =
        crate::sexpr::parse(base.content.strip_prefix("Context:\n").unwrap()).unwrap();
    let full = crate::sexpr::parse(next.content.strip_prefix("Context:\n").unwrap()).unwrap();
    for k in ["id", "trigger", "signal-batch"] {
        *restored
            .get_path_mut(&["kernel", "current-activation", k])
            .unwrap() = short
            .clone()
            .get_path_mut(&["kernel", "patch-current-activation", k])
            .unwrap()
            .clone();
    }
    assert_eq!(
        restored.get_path(&["kernel", "current-activation"]),
        full.get_path(&["kernel", "current-activation"])
    );
    assert!(short.to_string().contains("(model-selection same-as-seed)"));
    let changed = make(&message("new", "bob", "other"));
    assert!(changed.to_string().contains("(principal bob)"));
    assert!(changed
        .to_string()
        .contains("(model-selection (default other)"));
    assert!(!changed.to_string().contains("patch-current-activation"));
}

#[test]
fn delta_live_fields_round_trip_from_the_seed_without_an_earlier_tail() {
    let base = "(context (inbox) (observation-state)
        (session-directory (session (id s) (last-activity before) (active-activations a)))
        (kernel (active-session s)
            (current-activation (id a) (principal p) (root-turn old) (trigger start) (signal-batch (signal start)) (model m))
            (thread-scheduler (threads (thread (id t) (root-turn root) (session s) (kind dialogue_turn)
                (lifecycle open) (phase running) (revision 1) (executor self) (delivery none)
                (supervision (generation 1)) (supervisor router))) (thread-groups) (queue))
            (context-pressure (level normal) (estimated-tokens 700) (token-accuracy heuristic)
                (soft-limit 800) (hard-limit 1000) (active-frames 1) (active-observations 1))
            (turn-control (attempt 1) (context-transactions-used 0) (context-transactions-limit 2)
                (context-tx-available true) (phase work)))
        (evaluation-environment (local-time (current then))
            (session-io-return (carrier native_v3) (delivery_id old)
            (caller_format (id morphz.chat) (version 1) (encoding json))
            (body_value_schema (object (type string) (description ordinary)))
            (annotations_enabled true) (annotation_observation_refs) (output native_message)))
        (evaluate (activation a) (thread t) (root-input @e1) (mode user-request)
            (identity-boundary keep-the-current-principal-and-session)))";
    let current = base
        .replace("before", "now")
        .replace("(current then)", "(current today)")
        .replace("(delivery_id old)", "(delivery_id new)")
        .replace(
            "(annotation_observation_refs)",
            "(annotation_observation_refs @e7)",
        )
        .replace("(root-turn old)", "(root-turn next)")
        .replace("dialogue_turn", "execution")
        .replace("revision 1", "revision 3")
        .replace(
            "(supervisor router)",
            "(supervisor router) (execution-target mac)",
        )
        .replace("normal", "warning")
        .replace("700", "850")
        .replace("heuristic", "actual")
        .replace("active-observations 1", "active-observations 2")
        .replace("attempt 1", "attempt 2")
        .replace("context-transactions-used 0", "context-transactions-used 1");
    let message = |text: &str| Message {
        role: "user".into(),
        name: None,
        tool_calls: None,
        tool_call_id: None,
        content: format!("Context:\n{text}"),
    };
    let encode = |next: &str| {
        let view = current_evaluation_forms(
            &message(base),
            &message(next),
            "Context:",
            Some(0),
            None,
            None,
        )
        .unwrap();
        let step = prompt_cache_turn_entry_delta("root", "now", 2, view.forms);
        let patch = compact_split_evaluation(view.patch.unwrap(), &step).unwrap();
        assert!(step.text.contains("(hard-limit ") && step.text.contains("(delivery_id new)"));
        assert!(patch.text.len() < step.text.len());
        crate::sexpr::parse(&patch.text).unwrap()
    };
    let short = encode(&current);
    let wire = short.to_string();
    for v in [
        "(delivery_id new)",
        "(annotation_observation_refs @e7)",
        "(current today)",
        "(body_value_schema same-as-seed)",
        "(execution-target mac)",
        "(root-turn next)",
        "(level warning)",
        "(context-transactions-used 1)",
    ] {
        assert!(wire.contains(v), "{v}");
    }
    let seed = crate::sexpr::parse(base).unwrap();
    let full = crate::sexpr::parse(&current).unwrap();
    for path in [
        &["kernel", "context-pressure"][..],
        &["kernel", "turn-control"],
        &["kernel", "current-activation"],
        &["kernel", "thread-scheduler", "threads", "thread"],
    ] {
        let mut keys = path.to_vec();
        let tag = format!("patch-{}", path.last().unwrap());
        *keys.last_mut().unwrap() = &tag;
        let SExpr::List(patch) = short.get_path(&keys).unwrap() else {
            panic!()
        };
        let mut restored = seed.get_path(path).unwrap().clone();
        for field in &patch[1..] {
            let SExpr::List(items) = field else { panic!() };
            let SExpr::Atom(key) = &items[0] else {
                panic!()
            };
            if let Some(slot) = restored.get_path_mut(&[key]) {
                *slot = field.clone();
            } else {
                assert_eq!(key, "execution-target");
                let SExpr::List(row) = &mut restored else {
                    panic!()
                };
                row.push(field.clone());
            }
        }
        assert_eq!(Some(&restored), full.get_path(path));
    }
    for (from, to, absent) in [
        ("generation 1", "generation 2", "patch-thread"),
        ("delivery none", "delivery pending", "patch-thread"),
        ("(id t)", "(id p2)", "patch-thread"),
        ("(supervisor router)", "(supervisor peer)", "patch-thread"),
        (
            "(thread (id t)",
            "(thread (id peer)) (thread (id t)",
            "patch-thread",
        ),
        (
            "(hard-limit 1000)",
            "(hard-limit 900)",
            "patch-context-pressure",
        ),
        (
            "(context-transactions-limit 2)",
            "(context-transactions-limit 3)",
            "patch-turn-control",
        ),
        (
            "(type string)",
            "(type number)",
            "body_value_schema same-as-seed",
        ),
        (
            "(annotations_enabled true)",
            "(annotations_enabled false)",
            "body_value_schema same-as-seed",
        ),
        (
            "(version 1)",
            "(version 2)",
            "body_value_schema same-as-seed",
        ),
        ("(principal p)", "(principal q)", "patch-current-activation"),
    ] {
        let other = encode(&current.replace(from, to)).to_string();
        assert!(
            !other.contains(absent) && other.contains(to),
            "{to} => {other}"
        );
    }
}
#[test]
fn delta_projected_schema_survives_only_verified_ref_updates() {
    use crate::orchestrator::orchestrator::prompts::rebind_context_return;
    use crate::session_io::response::ReturnBinding;
    let old = ReturnBinding::new("t", 1, "act", true).with_native_output();
    let mut slot = old.expression();
    slot.set_path(&["body_value_schema"], SExpr::Atom("same-as-seed".into()))
        .unwrap();
    let part = |text| ModelTextPart {
        text,
        cache_boundary_after: false,
        cache_boundary_candidate_after: false,
    };
    let parts = vec![
        part(format!(
            "Context:\n(context (evaluation-environment {}))",
            old.expression()
        )),
        part(format!(
            "\n(context-delta (operation set-active-evaluation) (evaluation-environment {slot}))"
        )),
        part("\n(current-response-annotations (source (ref @e2)))".into()),
    ];
    let mut message = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: parts.clone(),
            prompt_cache_key: None,
        },
    )
    .unwrap();
    message.name = Some(crate::llm::MODEL_DELTA_TAIL_NAME.into());
    let mut next = old.clone();
    next.annotation_observation_refs.push("@e7".into());
    let check = |prior: Option<&ReturnBinding>, binding: &ReturnBinding, expected: &SExpr| {
        let new = rebind_context_return(&message, "Context:", binding, prior).unwrap();
        assert_eq!(message.name, new.name);
        let updated = segmented_model_text(&new).unwrap();
        assert_eq!(updated.parts[0], parts[0]);
        assert_eq!(updated.parts[2], parts[2]);
        let tree = crate::sexpr::parse(updated.parts[1].text.trim()).unwrap();
        assert_eq!(
            tree.get_path(&["evaluation-environment", "session-io-return"]),
            Some(expected)
        );
    };
    let mut projected = next.expression();
    projected
        .set_path(&["body_value_schema"], SExpr::Atom("same-as-seed".into()))
        .unwrap();
    check(Some(&old), &next, &projected);
    check(None, &next, &next.expression());
    let mut changed = next.clone();
    changed.body_value_schema = Some(serde_json::json!({"type":"number"}));
    check(Some(&old), &changed, &changed.expression());
    changed = next.clone();
    changed.delivery_id = "retry".into();
    check(Some(&old), &changed, &changed.expression());
    changed = old.clone();
    changed.annotation_observation_refs = vec!["@e6".into()];
    check(Some(&changed), &next, &next.expression());
}

#[test]
fn delta_recall_is_runtime_only_for_calls_and_outputs() {
    for topic in ["chat/tool_output", "chat/assistant_call"] {
        let mut obs = receipt_delta_test_observation("read", 2);
        obs.topic = topic.into();
        obs.usage.referenced_by_active_frames = 3;
        obs.usage.recall_count_total = 5;
        obs.usage.recall_count_recent = 2;
        obs.usage.last_recalled_sequence = Some(8);
        assert!(context_observation_supports_delta(&obs));
        assert!(MindAdditions::default().supports(&obs));
        assert_eq!(obs.usage.recall_count_total, 5);
        let mut changed = obs.clone();
        changed.protected = true;
        assert!(!context_observation_supports_delta(&changed));
        changed = obs.clone();
        changed.retrievable = false;
        assert!(!context_observation_supports_delta(&changed));
        changed = obs.clone();
        changed.freshness.latest = Some(false);
        assert!(!context_observation_supports_delta(&changed));
        changed = obs;
        changed.usage.reference_count_total = 1;
        assert!(!context_observation_supports_delta(&changed));
        assert!(!MindAdditions::default().supports(&changed));
    }
}

#[test]
fn delta_alert_is_visible_and_only_the_first_quiet_step_acknowledges_it() {
    let kernel = |s: &str| crate::sexpr::parse(s).unwrap();
    let mut forms = vec![kernel("(kernel (wake (cause tool-output)))")];
    let alert = prompt_cache_turn_entry_delta(
        "root",
        "a",
        1,
        vec![kernel("(kernel (context-pressure (level warning)))")],
    );
    let snapshot = forms.clone();
    acknowledge_pressure_recovery(&mut forms, std::slice::from_ref(&alert));
    assert_eq!(
        forms[0].get_path(&["context-pressure", "level"]),
        Some(&delta_atom("normal"))
    );
    let recovered = prompt_cache_turn_entry_delta("root", "b", 2, forms);
    let mut quiet = snapshot.clone();
    acknowledge_pressure_recovery(&mut quiet, &[alert, recovered]);
    assert_eq!(quiet, snapshot);
    let original = "(context (protocol v1) (evaluation-profile none) (inbox) (observation-state) (mind) (session-directory) (kernel (context-pressure (level warning)) (wake active)) (evaluation-environment today) (evaluate now))";
    let message = |raw: &str| Message {
        role: "user".into(),
        content: format!("Test\n{raw}"),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    };
    let warning = message(original);
    let normal = message(&original.replace("(context-pressure (level warning)) ", ""));
    let compare = |a: &Message, b: &Message| {
        current_evaluation_forms(a, b, "Test", None, None, None).unwrap()
    };
    assert!(compare(&normal, &warning).reports_pressure("warning"));
    assert!(compare(&warning, &normal).reports_pressure("normal"));
    assert!(!compare(&normal, &normal).reports_pressure("warning"));
}

#[test]
fn delta_execution_appends_results_and_keeps_decision_changes_explicit() {
    let seed = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![ModelTextPart {
                text: "(context (inbox))".into(),
                cache_boundary_after: true,
                cache_boundary_candidate_after: false,
            }],
            prompt_cache_key: Some("fixture".into()),
        },
    )
    .unwrap();
    let mut history = Vec::new();
    let mut prior = Vec::new();
    for i in 1..=3 {
        let source = i * 10;
        let result = source + 1;
        history.push(PromptCacheStructuredDelta {
            source_sequence:result,observation_id:format!("obs{result}"),
            source_observation_id:None, covered_assistant_call_id:None,
            kind:PromptCacheDeltaKind::ToolOutput,
            text:format!(r#"(context-delta (operation append-inbox-observation) (source (ref @e{source})) (inbox-append (observation (ref @e{result}) (tool read) (tool-status success) (content (text "(thread bogus) (context-pressure (level warning))")))))"#)
        });
        let body = format!("(context-delta (operation set-active-evaluation)
            (kernel (cognitive-clock (tick {i}))
              (current-activation (id x{i}) (trigger (event @e{result}) (kind chat/tool_output)) (signal-batch (signal (kind chat/tool_output) (observation-ref @e{result}))))
              (wake (event @e{result}) (tool read) (visible-in-inbox true) (cause tool-output))
              (thread-scheduler (threads (thread (id t) (root-turn root) (kind execution) (lifecycle open) (phase running) (revision 3) (executor self) (delivery none) (supervisor dialogue-router) (supervision (generation 3)) (execution-target mac))) (thread-groups) (queue))
              (turn-control (phase work) (attempt 2) (context-tx-available true) (context-transactions-used 0) (context-transactions-limit 6)))
            (evaluation-environment (model-selection same-as-seed) (local-time (current 2026-12-15T10:20:0{i}+08:00))
              (session-io-return (carrier native_v3) (delivery_id binding{i}) (caller_format (id morphz.chat)) (body_value_schema same-as-seed) (annotations_enabled false) (annotation_observation_refs)))
            (evaluate (activation (id x{i}) (principal p)) (thread (kind execution) (origin-turn root) (id t)) (root-input (observation-ref @e1))))");
        let mut entry = prompt_cache_turn_entry_delta("root", &format!("x{i}"), result, vec![]);
        entry.text = body.clone();
        history.push(entry.clone());
        let mut patch = entry.clone();
        patch.text = body
            .replace("(current-activation ", "(patch-current-activation ")
            .replace("(turn-control ", "(patch-turn-control ")
            .replace(" (context-transactions-limit 6)", "")
            .replace("(evaluate ", "(patch-evaluate ")
            .replace("(thread (id t)", "(patch-thread (id t)");
        let encode = |chain: &[PromptCacheStructuredDelta], step: &PromptCacheStructuredDelta| {
            let full = split_state_delta_message(&seed, chain, None, "scope", Some(step)).unwrap();
            append_execution_message(&full, chain, SessionPosture::Work).unwrap_or(full)
        };
        if i == 1 {
            let mut scheduled = history.clone();
            scheduled.last_mut().unwrap().text =
                body.replace("(queue)", "(queue (scheduled (id alarm)))");
            let mut status = patch.clone();
            status.text = patch.text.replace("(queue)", "(queue same-as-seed)");
            assert_eq!(
                encode(&scheduled, &status).name.as_deref(),
                Some(crate::llm::MODEL_APPEND_DELTA_NAME)
            );
            for change in ["(queue)", "(queue (scheduled (id other)))"] {
                status.text = patch.text.replace("(queue)", change);
                assert!(model_visible_message_text(&encode(&scheduled, &status))
                    .contains("(operation set-active-evaluation)"));
            }
        }
        let msg = encode(&history, &patch);
        assert_eq!(
            msg.name.as_deref(),
            Some(crate::llm::MODEL_APPEND_DELTA_NAME)
        );
        let parts = segmented_model_text(&msg).unwrap().parts;
        assert_eq!(parts.len(), i as usize + 1);
        assert!(parts.starts_with(&prior));
        let text = model_visible_message_text(&msg);
        assert!(!text.contains("(operation set-active-evaluation)"));
        assert!(text.contains("(execution-binding (thread t) (root-input @e1)"));
        assert_eq!(text.matches("(step-rule ").count(), 1);
        assert_eq!(text.matches("(execution-binding ").count(), 1);
        assert!(text.contains(&format!("(tool-step @e{result} 2026-12-15T10:20:0{i}")));
        assert!(text.contains("(thread bogus)"));
        // A material state change still requires a complete evaluation.
        let mut changed = patch.clone();
        changed.text = changed.text.replacen(
            "(kernel ",
            "(observation-state (state (ref @e11) (protected true))) (kernel ",
            1,
        );
        assert!(model_visible_message_text(&encode(&history, &changed))
            .contains("(operation set-active-evaluation)"));
        let rebound = replace_context_return_binding(
            &msg,
            "Test",
            &crate::session_io::response::ReturnBinding::new("t", 1, "new", false),
        )
        .unwrap();
        let rebound = segmented_model_text(&rebound).unwrap();
        assert!(rebound.parts.starts_with(&parts));
        assert!(rebound
            .parts
            .last()
            .unwrap()
            .text
            .contains("replace-session-io-return"));
        prior = parts;
        let fallback = |m: Message| {
            assert_ne!(m.name.as_deref(), Some(crate::llm::MODEL_APPEND_DELTA_NAME));
            assert!(model_visible_message_text(&m).contains("(operation set-active-evaluation)"));
        };
        if i == 1 {
            // The input alone must never be interpreted as a receipt. Exact
            // matching is checked on the outgoing view after the late rebind.
            let mut annotated = history.clone();
            let args =
                serde_json::json!({"_morphz":{"intent":"read","execution":{"progress":"reading"}}});
            annotated[0].text = annotated[0].text.replace(
                "(source (ref @e10))",
                &format!(
                    "(source (ref @e10) (tool-call (arguments {})))",
                    crate::sexpr::SExpr::Atom(args.to_string())
                ),
            );
            let mut enabled = patch.clone();
            enabled.text = enabled
                .text
                .replace("annotations_enabled false", "annotations_enabled true")
                .replace(
                    "(annotation_observation_refs)",
                    "(annotation_observation_refs @e11)",
                );
            let project = |receipt: &str| {
                let tail = ModelTextPart {
                    text: format!("\n(current-response-annotations {receipt})"),
                    cache_boundary_after: false,
                    cache_boundary_candidate_after: false,
                };
                let full = split_state_delta_message(
                    &seed,
                    &annotated,
                    Some(&tail),
                    "scope",
                    Some(&enabled),
                )
                .unwrap();
                append_execution_message(&full, &annotated, SessionPosture::Work).unwrap_or(full)
            };
            let accepted =
                "(execution t) (generation 3) (accepted-by-source @e10 execution.progress intent)";
            // A previous failed result cannot authorize a trailing annotation.
            // Without annotations the same result is just a historical fact.
            let mut with_failure = history.clone();
            with_failure[0].source_sequence = 9;
            with_failure[0].observation_id = "obs9".into();
            with_failure[0].text = with_failure[0]
                .text
                .replace("@e10", "@e8")
                .replace("@e11", "@e9")
                .replace("tool-status success", "tool-status failed");
            with_failure[1].source_sequence = 9;
            with_failure[1].observation_id = "turn-entry:root:x0".into();
            with_failure[1].text = body.replace("x1", "x0").replace("@e11", "@e9");
            with_failure.extend_from_slice(&annotated);
            assert_eq!(
                encode(&with_failure, &patch).name.as_deref(),
                Some(crate::llm::MODEL_APPEND_DELTA_NAME)
            );
            let tail = ModelTextPart {
                text: format!("\n(current-response-annotations {accepted})"),
                cache_boundary_after: false,
                cache_boundary_candidate_after: false,
            };
            let explicit = split_state_delta_message(
                &seed,
                &with_failure,
                Some(&tail),
                "scope",
                Some(&enabled),
            )
            .unwrap();
            assert!(
                append_execution_message(&explicit, &with_failure, SessionPosture::Work).is_none()
            );
            let compact = project(accepted);
            assert_eq!(
                compact.name.as_deref(),
                Some(crate::llm::MODEL_APPEND_DELTA_NAME)
            );
            let stable = segmented_model_text(&compact).unwrap().parts;
            assert!(!model_visible_message_text(&compact).contains("(accepted-by-source @e10"));
            for (from, to) in [
                ("execution t", "execution peer"),
                ("generation 3", "generation 4"),
                ("@e10", "@e99"),
                ("execution.progress intent", "intent"),
                ("execution.progress intent", "intent execution.progress"),
                ("accepted-by-source", "unknown"),
            ] {
                let expanded = project(&accepted.replace(from, to));
                assert!(segmented_model_text(&expanded)
                    .unwrap()
                    .parts
                    .starts_with(&stable));
                fallback(expanded);
            }
        }
        if i == 1 {
            let mut spent = history.clone();
            let mut restored = patch.clone();
            for entry in [spent.last_mut().unwrap(), &mut restored] {
                entry.text = entry
                    .text
                    .replace("transactions-used 0", "transactions-used 1");
            }
            let resumed = encode(&spent, &restored);
            assert_eq!(
                resumed.name.as_deref(),
                Some(crate::llm::MODEL_APPEND_DELTA_NAME)
            );
            assert!(model_visible_message_text(&resumed)
                .contains("(context-transactions-used 1) (context-tx-available true)"));
            // A different live count or an exhausted canonical budget cannot
            // silently enable context_tx by inheriting an older binding.
            fallback(encode(&spent, &patch));
            let last = spent.last_mut().unwrap();
            last.text = last
                .text
                .replace("transactions-limit 6", "transactions-limit 1");
            fallback(encode(&spent, &restored));
        }
        for (old, new) in [
            ("(kernel ", "(kernel (context-pressure (level warning)) "),
            ("(kernel ", "(kernel (concurrent-activations peer) "),
            ("(attempt 2)", "(attempt invalid)"),
            ("(attempt 2)", "(attempt 3)"),
            (
                "(context-transactions-used 0)",
                "(context-transactions-used 1)",
            ),
            ("(phase work)", "(phase finalizing)"),
            (
                "(context-tx-available true)",
                "(context-tx-available false)",
            ),
            ("(queue)", "(queue (thread pending))"),
            (
                "(signal-batch ",
                "(signal-batch (signal (kind chat/user_message)) ",
            ),
            ("(origin-turn root)", "(origin-turn other)"),
            ("(id t)", "(id other)"),
            ("(principal p)", "(principal changed)"),
            ("(execution-target mac)", "(execution-target other)"),
            (
                "(session-io-return ",
                "(runtime-directive maintain) (session-io-return ",
            ),
            ("(id morphz.chat)", "(id typed)"),
            ("(annotations_enabled false)", "(annotations_enabled true)"),
        ] {
            let mut variant = patch.clone();
            variant.text = variant.text.replace(old, new);
            assert_ne!(variant.text, patch.text);
            fallback(encode(&history, &variant));
        }
        let mut failed = history.clone();
        let last = failed.len() - 2;
        failed[last].text = failed[last]
            .text
            .replace("tool-status success", "tool-status failed");
        fallback(encode(&failed, &patch));
        fallback(split_state_delta_message(&seed, &history, None, "scope", Some(&patch)).unwrap());
    }
}

#[tokio::test]
async fn delta_new_root_can_reuse_a_clean_seed_hidden_by_a_late_retired_peer() {
    use crate::orchestrator::orchestrator::activation::DeltaLookup;
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("peer.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let config = crate::config::OrchestratorConfig::default();
    let worker = Orchestrator::new_test_with_context_engine(
        Arc::new(InMemoryEventBus::new()),
        store.clone(),
        None,
        store.clone(),
        Arc::new(NeverCalledClient),
        Arc::new(Registry::new()),
        config.clone(),
        Arc::new(ContextEngine::new(store.clone(), config).with_session_store(store.clone())),
        Arc::new(TimerEngine::new(store.clone())),
        None,
    )
    .unwrap();
    let message = |id: u64| {
        Message {
        role: "user".into(),
        content: format!("Context:\n(context (inbox (observation (ref @e{id}))) (observation-state) (mind) (session-directory) (kernel (active-session s)) (evaluation-environment) (evaluate))"),
        name: None, tool_calls: None, tool_call_id: None,
    }
    };
    let seed = |version: u64, id: u64, root: &str| {
        prompt_cache_transport_seed(
            "l".into(),
            &message(id),
            BTreeSet::from([format!("ev{id}")]),
            vec![],
        )
        .with_session_metadata(PromptCacheSessionSeedMetadata {
            session_contract_digest: Some("contract".into()),
            root_turn_id: Some(root.into()),
            context_version: Some(version),
            session_directory_fingerprint: Some("directory".into()),
            observation_state_fingerprint: Some("state".into()),
            pressure_level: Some("normal".into()),
            seed_max_observation_sequence: Some(id),
        })
    };
    for (seq, root, version, frontier, id) in [
        (10, "old", 1, 3, 1),
        (20, "maintainer", 2, 16, 2),
        (30, "late", 1, 12, 1),
    ] {
        let mut payload = json!({"session_id":"s","root_turn_id":root,"context_snapshot_version":version,
            "context_view_manifest":{"event_sequence_upper_bound":frontier}});
        if seq == 30 {
            payload["prompt_cache_lineage_step"] = json!({"version":seed(1,1,"old").version,"seed_event_id":"call-10","seed_event_sequence":10,"appended_deltas":[]});
        } else {
            payload["prompt_cache_transport_seed"] = json!(seed(version, id, root));
        }
        sqlx::query("INSERT INTO events(rowid,id,session_id,root_turn_id,type,topic,timestamp,actor,payload) VALUES(?,?,'s',?,'agent_call','chat/assistant_call','2026-01-01T00:00:00Z','test',?)")
        .bind(seq).bind(format!("call-{seq}")).bind(root).bind(payload.to_string()).execute(store.pool()).await.unwrap();
    }
    let observations = [receipt_delta_test_observation("ev2", 2)];
    let retired = BTreeSet::from(["ev1".into()]);
    let req = SessionDeltaCacheRequest {
        context_id: "c",
        principal_id: Some("p"),
        max_bytes: 65536,
        session_id: "s",
        root_turn_id: "new",
        activation_id: "new-act",
        event_sequence_upper_bound: 31,
        event_visibility_snapshot: None,
        legacy_contract_digest: "l",
        session_contract_digest: "contract",
        posture: SessionPosture::Work,
        allow_cross_turn: true,
        allow_bound_turn: true,
        split_state: true,
        context_version: 2,
        session_directory_fingerprint: "directory",
        observation_state_fingerprint: "state",
        pressure_level: "normal",
        mind_source_labels: None,
        retired_observation_ids: &retired,
        context_observations: &observations,
        media: &HashMap::new(),
        protocol: ResponseAnnotationProtocol::On,
        current_context_message: &message(2),
        context_message_prefix: "Context:",
    };
    match worker
        .structured_delta_cache_transport_for_session(SessionDeltaCacheRequest { ..req })
        .await
        .unwrap()
    {
        DeltaLookup::Reuse(env, _) => {
            assert_eq!(env.prompt_cache_seed_event_sequence, Some(20));
            assert!(env
                .prompt_cache_transport_seed
                .unwrap()
                .context_observation_ids
                .is_disjoint(&retired));
        }
        DeltaLookup::Start(reason) => panic!("unexpected rebase: {reason:?}"),
    }
    let all_retired = BTreeSet::from(["ev1".into(), "ev2".into()]);
    let changed = message(3);
    for denied in [
        SessionDeltaCacheRequest {
            allow_cross_turn: false,
            ..req
        },
        SessionDeltaCacheRequest {
            root_turn_id: "late",
            ..req
        },
        SessionDeltaCacheRequest {
            root_turn_id: "old",
            ..req
        },
        SessionDeltaCacheRequest {
            session_contract_digest: "other",
            ..req
        },
        SessionDeltaCacheRequest {
            retired_observation_ids: &all_retired,
            ..req
        },
        SessionDeltaCacheRequest {
            context_observations: &[],
            ..req
        },
        SessionDeltaCacheRequest {
            current_context_message: &changed,
            ..req
        },
        SessionDeltaCacheRequest {
            pressure_level: "critical",
            ..req
        },
    ] {
        assert!(matches!(
            worker
                .structured_delta_cache_transport_for_session(denied)
                .await
                .unwrap(),
            DeltaLookup::Start(_)
        ));
    }
    // Objective completion deliberately records a call without a Seed.
    // It must neither evict an eligible branch nor hide a changed privilege.
    let prepare = json!({"session_id":"s","root_turn_id":"closure",
        "tool_calls":[{"function":{"name":"objective_update"}}]});
    sqlx::query("INSERT INTO events(rowid,id,session_id,root_turn_id,type,topic,timestamp,actor,payload)
        VALUES(31,'completion','s','closure','agent_call','chat/assistant_call','2026-01-01T00:00:00Z','test',?)")
        .bind(prepare.to_string()).execute(store.pool()).await.unwrap();
    let restored = worker
        .structured_delta_cache_transport_for_session(SessionDeltaCacheRequest { ..req })
        .await
        .unwrap();
    match restored {
        DeltaLookup::Reuse(env, _) => assert_eq!(env.prompt_cache_seed_event_sequence, Some(20)),
        DeltaLookup::Start(why) => panic!("pointerless completion blocked the reader: {why:?}"),
    }
    for denied in [
        SessionDeltaCacheRequest {
            session_contract_digest: "revoked",
            ..req
        },
        SessionDeltaCacheRequest {
            allow_cross_turn: false,
            ..req
        },
        SessionDeltaCacheRequest {
            retired_observation_ids: &all_retired,
            ..req
        },
        SessionDeltaCacheRequest {
            context_observations: &[],
            ..req
        },
        SessionDeltaCacheRequest {
            pressure_level: "critical",
            ..req
        },
    ] {
        assert!(matches!(
            worker
                .structured_delta_cache_transport_for_session(denied)
                .await
                .unwrap(),
            DeltaLookup::Start(_)
        ));
    }
}

#[test]
fn delta_inbox_boundaries_preserve_authorized_rows_and_rebind_only_the_tail() {
    use crate::session_io::response::ReturnBinding;
    let prefix = "Runtime Context";
    for (mind_len, mind_first) in [(0, false), (36_000, false), (120_000, true)] {
        let make = |last: &str| {
            let body = "核对证据(mind)".repeat(2600);
            let mind = "a".repeat(mind_len);
            let text = format!(
                r#"(context (protocol (version 2)) (evaluation-profile none)
                (inbox (observation (ref @e1) (text "{body}")) (observation (ref @e2) (text "{body}"))
                    (observation (ref @e3) (text "{last}")))
                (observation-state) (mind (frame (id f) (body "{mind}")))
                (session-directory) (kernel (active-principal (id p))) (evaluation-environment) (evaluate (thread t1)))"#
            );
            compose_segmented_context_message(
                prefix,
                &text,
                EvaluationContextOverlay {
                    return_binding: Some(&ReturnBinding::new("t1", 1, "old", true)),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        let before = make("retired-row");
        let after = make("visible-row");
        let encode = |m| split_state_delta_message(m, &[], None, "session", None).unwrap();
        let previous = segmented_model_text(&encode(&before)).unwrap();
        let now = segmented_model_text(&encode(&after)).unwrap();
        let n = now.parts.len() - 1;
        assert_eq!(previous.mind_prefix, mind_first);
        assert_eq!(now.mind_prefix, mind_first);
        assert_eq!(n, 2 + usize::from(mind_first));
        assert_eq!(previous.parts[..n], now.parts[..n]);
        assert_ne!(previous.parts[n], now.parts[n]);
        assert!(!now.visible_text().contains("retired-row"));
        assert_eq!(now.prompt_cache_key, previous.prompt_cache_key);
        let parse =
            |s: &str| crate::sexpr::parse(s.strip_prefix("Runtime Context\n").unwrap()).unwrap();
        let canonical = parse(&model_visible_message_text(&after));
        let physical = parse(&now.visible_text());
        for name in [
            "protocol",
            "inbox",
            "mind",
            "observation-state",
            "evaluation-environment",
            "evaluate",
        ] {
            assert_eq!(physical.get_path(&[name]), canonical.get_path(&[name]));
        }
        let mut binding = ReturnBinding::new("t1", 1, "new", true);
        binding.annotation_observation_refs = vec!["@e3".into()];
        let rebound = replace_context_return_binding(&encode(&after), prefix, &binding).unwrap();
        let wire = segmented_model_text(&rebound).unwrap();
        assert_eq!(wire.parts[..n], now.parts[..n]);
        assert!(wire.parts[n]
            .text
            .contains("(annotation_observation_refs @e3)"));
    }
}
