use super::*;

#[tokio::test]
async fn context_engine_rebases_disjoint_lifecycle_and_relation_changes_but_fences_same_target() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("object-mvcc.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    );
    let context_id = "object-mvcc-context";

    engine
        .apply_context_transaction(
            context_id,
            "session-a",
            "(context-tx (base-version 0) (create frame-a (fact a)) (create frame-b (fact b)))",
        )
        .await
        .unwrap();
    engine
        .apply_context_transaction(
            context_id,
            "session-b",
            "(context-tx (base-version 1) (revise frame-b (fact b2)))",
        )
        .await
        .unwrap();

    let rebased = engine
        .apply_context_transaction(
            context_id,
            "session-a",
            "(context-tx (base-version 1) (protect frame-a) (relate frame-a supports frame-a))",
        )
        .await
        .unwrap();
    assert_eq!(rebased.before_version, 2);
    assert_eq!(rebased.after_version, 3);

    let conflict = engine
        .apply_context_transaction(
            context_id,
            "session-c",
            "(context-tx (base-version 2) (reason \"superseded\") (retire frame-a))",
        )
        .await
        .unwrap_err();
    assert!(conflict
        .to_string()
        .contains("Context lifecycle MVCC conflict"));

    let state = engine.load_current_mind(context_id, None).await.unwrap();
    assert_eq!(state.version, 3);
    assert!(state.protected.contains("frame-a"));
    assert!(state.relations.iter().any(|edge| {
        edge.subject == "frame-a" && edge.relation == "supports" && edge.object == "frame-a"
    }));
    assert_eq!(
        state.mutation_clocks.lifecycle_versions.get("frame-a"),
        Some(&3)
    );
    assert_eq!(
        state
            .mutation_clocks
            .relation_versions
            .get(&relation_mutation_key("frame-a", "supports", "frame-a")),
        Some(&3)
    );
    let commits = store
        .query(QueryFilter {
            topic: Some("chat/context_tx_committed".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let rebased_event = commits
        .iter()
        .find(|event| event.payload["after_version"] == json!(3))
        .unwrap();
    assert_eq!(rebased_event.payload["auto_rebased"], json!(true));
    assert_eq!(rebased_event.payload["mutation_clocks_version"], json!(1));
}

#[tokio::test]
async fn strict_context_commit_is_exactly_versioned_and_idempotent() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("strict-context.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    );
    let transaction = "(context-tx (base-version 0) (create certified-frame (fact certified)))";

    let committed = engine
        .apply_context_transaction_strict_with_id(
            "strict-context",
            "strict-session",
            transaction,
            "certificate-1",
        )
        .await
        .unwrap();
    let replay = engine
        .apply_context_transaction_strict_with_id(
            "strict-context",
            "strict-session",
            transaction,
            "certificate-1",
        )
        .await
        .unwrap();
    assert_eq!(replay.transaction_id, committed.transaction_id);
    assert_eq!(replay.before_version, committed.before_version);
    assert_eq!(replay.after_version, committed.after_version);
    assert_eq!(replay.reason, committed.reason);
    assert_eq!(replay.token_effect, committed.token_effect);
    assert_eq!(replay.changes, committed.changes);

    let reused_identity = engine
        .apply_context_transaction_strict_with_id(
            "strict-context",
            "strict-session",
            "(context-tx (base-version 0) (create different-frame (fact different)))",
            "certificate-1",
        )
        .await
        .unwrap_err();
    assert!(reused_identity
        .to_string()
        .contains("cannot be reused with different content"));

    let stale = engine
        .apply_context_transaction_strict_with_id(
            "strict-context",
            "strict-session",
            "(context-tx (base-version 0) (create stale-frame (fact stale)))",
            "certificate-2",
        )
        .await
        .unwrap_err();
    assert!(stale
        .to_string()
        .contains("Context transaction base version conflict"));

    let state = engine
        .load_current_mind("strict-context", None)
        .await
        .unwrap();
    assert_eq!(state.version, 1);
    assert_eq!(state.frames.len(), 1);
    assert_eq!(state.frames[0].id, "certified-frame");
    let committed_events = store
        .query(QueryFilter {
            topic: Some("chat/context_tx_committed".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(committed_events.len(), 1);
    assert_eq!(committed_events[0].id, "certificate-1");
}

#[tokio::test]
async fn identified_auto_rebased_context_commit_replays_from_its_original_request() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("identified-rebase.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    );
    engine
        .apply_context_transaction(
            "identified-rebase-context",
            "session-a",
            "(context-tx (base-version 0) (create frame-a (fact a)))",
        )
        .await
        .unwrap();
    let transaction = "(context-tx (base-version 0) (create frame-b (fact b)))";
    let committed = engine
        .apply_context_transaction_protecting_as_principal_with_id(
            "identified-rebase-context",
            "session-b",
            None,
            transaction,
            &BTreeSet::new(),
            "durable-effect-1",
        )
        .await
        .unwrap();
    assert_eq!(committed.before_version, 1);
    assert_eq!(committed.after_version, 2);

    let replay = engine
        .apply_context_transaction_protecting_as_principal_with_id(
            "identified-rebase-context",
            "session-b",
            None,
            transaction,
            &BTreeSet::new(),
            "durable-effect-1",
        )
        .await
        .unwrap();
    assert_eq!(replay.transaction_id, committed.transaction_id);
    assert_eq!(replay.before_version, 1);
    assert_eq!(replay.after_version, 2);
    let strict = engine
        .apply_context_transaction_strict_with_id(
            "identified-rebase-context",
            "session-b",
            transaction,
            "durable-effect-1",
        )
        .await
        .expect_err("a rebased receipt cannot certify an exact parent version");
    assert!(strict
        .downcast_ref::<RuntimeContextVersionConflict>()
        .is_some());
    assert_eq!(
        engine
            .load_current_mind("identified-rebase-context", None)
            .await
            .unwrap()
            .version,
        2
    );
}

#[tokio::test]
async fn identified_context_commit_replay_binds_the_original_principal() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("identified-principal.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "shared".into(),
            agent_id: "agent".into(),
            title: "Shared".into(),
        })
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn ContextStore>);
    let protected = BTreeSet::new();
    let apply = |principal| {
        engine.apply_context_transaction_protecting_as_principal_with_id(
            "shared",
            "same-session",
            principal,
            "(context-tx (base-version 0) (create shared-frame (fact first)))",
            &protected,
            "shared-effect-1",
        )
    };
    let committed = apply(Some("first")).await.unwrap();
    for other in [Some("second"), None] {
        apply(other)
            .await
            .expect_err("a different principal cannot claim the original receipt");
    }
    let replay = apply(Some("first")).await.unwrap();
    assert_eq!(replay.transaction_id, committed.transaction_id);
    let state = engine.load_current_mind("shared", None).await.unwrap();
    assert_eq!(state.version, 1);
    assert_eq!(
        state.frames[0].provenance.formed_principal_id.as_deref(),
        Some("first")
    );
}

#[tokio::test]
async fn protected_root_cannot_be_retired_indirectly_by_checkpoint_rollback() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("protected-rollback.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .append(Event::new(
            "request".into(),
            "User".into(),
            TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            serde_json::from_value(json!({
                "context_id": "shared", "session_id": "active", "text": "request"
            }))
            .unwrap(),
        ))
        .await
        .unwrap();
    let engine = ContextEngine::new(store, OrchestratorConfig::default());
    engine
        .apply_context_transaction(
            "shared",
            "other",
            "(context-tx (base-version 0) (reason earlier) (retire request)
             (checkpoint without-root) (restore request) (checkpoint with-root))",
        )
        .await
        .unwrap();
    let protected = BTreeSet::from(["request".to_string()]);
    let rollback = "(context-tx (base-version 1) (reason recover) (rollback without-root))";
    let error = engine
        .apply_context_transaction_protecting("shared", "active", rollback, &protected)
        .await
        .expect_err("a checkpoint must not retire an undelivered root");
    assert!(error.to_string().contains("causally protected"));
    assert_eq!(engine.mind_version("shared").await.unwrap(), 1);
    engine
        .apply_context_transaction_protecting(
            "shared",
            "active",
            "(context-tx (base-version 1) (reason recover) (rollback with-root))",
            &protected,
        )
        .await
        .unwrap();
    let state = engine.load_current_mind("shared", None).await.unwrap();
    assert!(!state.retired.contains("request"));
}

#[tokio::test]
async fn event_recall_payload_is_not_previewed_a_second_time() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("recall-preview.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    let config = OrchestratorConfig {
        observation_preview_chars: 1_200,
        ..Default::default()
    };
    let engine = ContextEngine::new(store, config);
    assert_eq!(engine.recall_chunk_chars(), 4_000);

    let text = serde_json::json!({
        "context_delivery": "full-event-chunk",
        "event_id": "source-event",
        "text": "x".repeat(1_500),
    })
    .to_string();
    let event = Event::new(
        "recall-output".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("recall")),
            ("text".to_string(), json!(text)),
        ]
        .into_iter()
        .collect(),
    );
    let observation = engine.to_observation(
        &event,
        &MindState::default(),
        ObservationMetadata::default(),
    );
    assert!(!observation.truncated);
    assert!(observation.preview.contains(&"x".repeat(1_500)));
}

#[tokio::test]
async fn context_view_manifest_tracks_actual_residency_not_lifecycle_shortcuts() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("context-view-manifest.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "manifest-context".to_string(),
            agent_id: "manifest-agent".to_string(),
            title: "Manifest Context".to_string(),
        })
        .await
        .unwrap();
    for (id, text) in [
        ("manifest-full", "short resident evidence".to_string()),
        (
            "manifest-preview",
            format!("preview-only evidence {}", "x".repeat(256)),
        ),
    ] {
        store
            .append(Event::new(
                id.to_string(),
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                serde_json::json!({
                    "context_id": "manifest-context",
                    "session_id": "manifest-session",
                    "text": text,
                })
                .as_object()
                .unwrap()
                .clone(),
            ))
            .await
            .unwrap();
    }
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig {
            observation_preview_chars: 32,
            ..OrchestratorConfig::default()
        },
    );
    let mut view = engine
        .build_context_encoding("manifest-context", "manifest-session", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(
        view.observations
            .iter()
            .find(|observation| observation.id == "manifest-full")
            .unwrap()
            .representation,
        "full"
    );
    assert_eq!(
        view.observations
            .iter()
            .find(|observation| observation.id == "manifest-preview")
            .unwrap()
            .representation,
        "preview"
    );
    view.state.frames.extend([
        ContextFrame {
            id: "active-frame".to_string(),
            body: "(fact active)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        },
        ContextFrame {
            id: "retired-frame".to_string(),
            body: "(fact retired)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        },
    ]);
    view.state.retired.insert("retired-frame".to_string());

    let manifest = ContextViewManifest::from_view(&view, ["continuation-tool-output".to_string()]);
    assert_eq!(
        manifest.resident_event_ids,
        vec![
            "continuation-tool-output".to_string(),
            "manifest-full".to_string(),
        ]
    );
    assert_eq!(manifest.resident_frame_ids, vec!["active-frame"]);
    assert!(
        !manifest
            .resident_event_ids
            .contains(&"manifest-preview".to_string()),
        "preview-only content must remain Recallable"
    );
    assert!(
        !manifest
            .resident_frame_ids
            .contains(&"retired-frame".to_string()),
        "retired content is non-resident and remains Recallable"
    );
}

#[tokio::test]
async fn recall_manifest_never_reads_events_committed_after_the_physical_view() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("recall-causal-frontier.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-causal-context".to_string(),
            agent_id: "recall-causal-agent".to_string(),
            title: "Recall physical visibility frontier".to_string(),
        })
        .await
        .unwrap();
    store
        .append(Event::new(
            "causal-before-view".to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "recall-causal-context",
                "session_id": "causal-session-a",
                "principal_id": "principal-a",
                "text": format!("CAUSAL-ORBIT before {}", "x".repeat(256)),
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();
    store
        .project_recall_outbox_batch("causal-frontier-before", 8)
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig {
            observation_preview_chars: 32,
            ..OrchestratorConfig::default()
        },
    )
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);
    let old_view = engine
        .build_context_encoding("recall-causal-context", "causal-session-a", &HashSet::new())
        .await
        .unwrap();
    let old_manifest = ContextViewManifest::from_view(&old_view, std::iter::empty());
    assert_eq!(old_manifest.event_sequence_upper_bound, 1);

    store
        .append(Event::new(
            "causal-after-view".to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "recall-causal-context",
                "session_id": "causal-session-b",
                "principal_id": "principal-b",
                "text": format!("CAUSAL-ORBIT after {}", "y".repeat(256)),
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();
    store
        .project_recall_outbox_batch("causal-frontier-after", 8)
        .await
        .unwrap();

    let old_page = engine
        .search_recall(RecallSearchRequest {
            context_id: "recall-causal-context".to_string(),
            query: "CAUSAL-ORBIT".to_string(),
            start_time: None,
            end_time: None,
            limit: 10,
            cursor: None,
            view_manifest: Some(old_manifest),
        })
        .await
        .unwrap();
    assert_eq!(old_page.matches.len(), 1);
    assert_eq!(old_page.matches[0].document_id, "causal-before-view");

    let fresh_view = engine
        .build_context_encoding("recall-causal-context", "causal-session-a", &HashSet::new())
        .await
        .unwrap();
    let fresh_page = engine
        .search_recall(RecallSearchRequest {
            context_id: "recall-causal-context".to_string(),
            query: "CAUSAL-ORBIT".to_string(),
            start_time: None,
            end_time: None,
            limit: 10,
            cursor: None,
            view_manifest: Some(ContextViewManifest::from_view(
                &fresh_view,
                std::iter::empty(),
            )),
        })
        .await
        .unwrap();
    assert_eq!(fresh_page.matches.len(), 2);
    assert!(fresh_page
        .matches
        .iter()
        .any(|hit| hit.document_id == "causal-after-view"));
}

#[tokio::test]
async fn session_outside_the_fifty_session_view_remains_recallable_across_principals() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("recall-swapped-session.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "swapped-context".to_string(),
            agent_id: "swapped-agent".to_string(),
            title: "Swapped Context".to_string(),
        })
        .await
        .unwrap();
    let mut all_event_ids = BTreeSet::new();
    for index in 0..=50 {
        let event_id = format!("swapped-event-{index:02}");
        all_event_ids.insert(event_id.clone());
        store
            .append(Event::new(
                event_id,
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                serde_json::json!({
                    "context_id": "swapped-context",
                    "session_id": format!("swapped-session-{index:02}"),
                    "principal_id": format!("principal-{}", index % 2),
                    "text": format!("SWAPPED-ORBIT evidence {index:02}"),
                })
                .as_object()
                .unwrap()
                .clone(),
            ))
            .await
            .unwrap();
    }
    loop {
        let batch = store
            .project_recall_outbox_batch("swapped-session-worker", 64)
            .await
            .unwrap();
        if batch.claimed == 0 {
            break;
        }
    }
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);
    let view = engine
        .build_context_encoding("swapped-context", "swapped-session-00", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(view.session_working_set.max_sessions, 50);
    assert_eq!(view.session_working_set.full_session_ids.len(), 50);
    assert_eq!(view.observations.len(), 50);
    assert_eq!(view.session_working_set.excluded.over_count, 1);
    let resident_event_ids = view
        .observations
        .iter()
        .map(|observation| observation.id.clone())
        .collect::<BTreeSet<_>>();
    let expected_swapped = all_event_ids
        .difference(&resident_event_ids)
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(expected_swapped.len(), 1);

    let page = engine
        .search_recall(RecallSearchRequest {
            context_id: "swapped-context".to_string(),
            query: "SWAPPED-ORBIT".to_string(),
            start_time: None,
            end_time: None,
            limit: 10,
            cursor: None,
            view_manifest: Some(ContextViewManifest::from_view(&view, std::iter::empty())),
        })
        .await
        .unwrap();
    assert_eq!(page.matches.len(), 1);
    assert_eq!(page.matches[0].document_id, expected_swapped[0]);
}

#[tokio::test]
async fn retired_observation_is_non_resident_and_remains_recallable() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("recall-retired-observation.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "retired-recall-context".to_string(),
            agent_id: "retired-recall-agent".to_string(),
            title: "Retired Recall".to_string(),
        })
        .await
        .unwrap();
    store
        .append(Event::new(
            "retired-recall-event".to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "retired-recall-context",
                "session_id": "retired-recall-session",
                "text": "RETIRED-ORBIT durable evidence",
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);
    engine
        .apply_context_transaction(
            "retired-recall-context",
            "retired-recall-session",
            "(context-tx (base-version 0) (reason evidence-consumed) (retire retired-recall-event))",
        )
        .await
        .unwrap();
    loop {
        let batch = store
            .project_recall_outbox_batch("retired-recall-worker", 32)
            .await
            .unwrap();
        if batch.claimed == 0 {
            break;
        }
    }
    let view = engine
        .build_context_encoding(
            "retired-recall-context",
            "retired-recall-session",
            &HashSet::new(),
        )
        .await
        .unwrap();
    assert!(view
        .observations
        .iter()
        .all(|observation| observation.id != "retired-recall-event"));
    let page = engine
        .search_recall(RecallSearchRequest {
            context_id: "retired-recall-context".to_string(),
            query: "RETIRED-ORBIT".to_string(),
            start_time: None,
            end_time: None,
            limit: 10,
            cursor: None,
            view_manifest: Some(ContextViewManifest::from_view(&view, std::iter::empty())),
        })
        .await
        .unwrap();
    assert_eq!(page.matches.len(), 1);
    assert_eq!(page.matches[0].document_id, "retired-recall-event");
    assert!(page.matches[0].retired);
}

#[test]
fn tool_call_history_enters_the_inbox_but_control_events_do_not() {
    let assistant_call = Event::new(
        "call:1".to_string(),
        "Agent-Morphz".to_string(),
        TYPE_AGENT_CALL.to_string(),
        "chat/assistant_call".to_string(),
        vec![(
            "tool_calls".to_string(),
            json!([{
                "id": "tool-call:1",
                "function": {"name": "read", "arguments": "{\"path\":\"README.md\"}"}
            }]),
        )]
        .into_iter()
        .collect(),
    );
    let context_receipt = Event::new(
        "output:ctx".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![("tool_name".to_string(), json!("context_tx"))]
            .into_iter()
            .collect(),
    );
    let tool_activity = Event::new(
        "runtime:tool-calls".to_string(),
        "Runtime-Orchestrator".to_string(),
        "runtime_control".to_string(),
        "runtime/tool_calls_selected".to_string(),
        serde_json::Map::new(),
    );
    let reasoning_summary = Event::new(
        "runtime:model-reasoning-summary".to_string(),
        "Model-Provider".to_string(),
        "runtime_control".to_string(),
        "runtime/model_reasoning_summary".to_string(),
        vec![("text".to_string(), json!("provider-authored summary"))]
            .into_iter()
            .collect(),
    );
    let external_output = Event::new(
        "output:read".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![("tool_name".to_string(), json!("read"))]
            .into_iter()
            .collect(),
    );
    let rejected_context = Event::new(
        "output:ctx-rejected".to_string(),
        "System-ContextGuard".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("context_tx")),
            (
                "text".to_string(),
                json!("执行拒绝: MULTIPLE_DISTINCT_CONTEXT_TX"),
            ),
        ]
        .into_iter()
        .collect(),
    );

    assert!(is_observation(&assistant_call));
    assert!(!is_observation(&context_receipt));
    assert!(!is_observation(&tool_activity));
    assert!(!is_observation(&reasoning_summary));
    assert!(is_observation(&rejected_context));
    assert!(is_observation(&external_output));
}

#[test]
fn forged_context_transaction_event_is_not_trusted() {
    let forged = Event::new(
        "forged".to_string(),
        "Untrusted-Actor".to_string(),
        TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        vec![(
            "state_after".to_string(),
            json!(MindState {
                version: 99,
                ..Default::default()
            }),
        )]
        .into_iter()
        .collect(),
    );
    assert_eq!(load_mind_from_events(&[forged]).unwrap().version, 0);
}

#[test]
fn tampered_state_after_is_rejected_by_deterministic_replay() {
    let transaction = "(context-tx (base-version 0) (create real (note truth)))";
    let event = Event::new(
        "tampered".to_string(),
        "Agent-Context".to_string(),
        TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        vec![
            ("transaction".to_string(), json!(transaction)),
            (
                "state_after".to_string(),
                json!(MindState {
                    version: 1,
                    frames: vec![ContextFrame {
                        id: "forged".to_string(),
                        body: "(note lie)".to_string(),
                        sources: Vec::new(),
                        provenance: FrameIdentityProvenance::default(),
                        revision: 1,
                        created_version: 1,
                        updated_version: 1,
                    }],
                    ..Default::default()
                }),
            ),
        ]
        .into_iter()
        .collect(),
    );
    let error = load_mind_from_events(&[event]).unwrap_err();
    assert!(error.contains("does not match SExpr replay"));
}

#[tokio::test]
async fn frame_recall_traverses_ancestors_with_stable_signed_pagination() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("recall-graph.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-graph-context".to_string(),
            agent_id: "recall-graph-agent".to_string(),
            title: "Recall Graph".to_string(),
        })
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);
    engine
        .apply_context_transaction(
            "recall-graph-context",
            "recall-graph-session",
            "(context-tx (base-version 0) (create A (fact a)) (create B (fact b)) (create D (fact d)))",
        )
        .await
        .unwrap();
    engine
        .apply_context_transaction(
            "recall-graph-context",
            "recall-graph-session",
            "(context-tx (base-version 1) (derive C (from A B) (summary c)) (derive E (from C D) (summary e)) (retire A B) (reason \"consolidated\"))",
        )
        .await
        .unwrap();

    let request = |depth, max_nodes, cursor| FrameRecallRequest {
        context_id: "recall-graph-context".to_string(),
        frame_id: "E".to_string(),
        depth,
        direction: FrameRecallDirection::Ancestors,
        include_bodies: true,
        include_events: false,
        frames_only: false,
        max_nodes,
        cursor,
        view_manifest: None,
    };
    let depth_zero = engine
        .recall_frame_graph(request(0, 32, None))
        .await
        .unwrap();
    assert_eq!(depth_zero.nodes.len(), 1);
    assert_eq!(
        depth_zero
            .edges
            .iter()
            .map(|edge| edge.object.as_str())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from(["C", "D"]),
        "depth=0 still exposes the root's direct addressing edges"
    );
    let depth_one = engine
        .recall_frame_graph(request(1, 32, None))
        .await
        .unwrap();
    assert_eq!(depth_one.nodes.len(), 3);
    let depth_two = engine
        .recall_frame_graph(request(2, 32, None))
        .await
        .unwrap();
    let ids = depth_two
        .nodes
        .iter()
        .map(|node| match node {
            FrameRecallNode::Frame { id, .. } | FrameRecallNode::Event { id, .. } => id.clone(),
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(
        ids,
        ["A", "B", "C", "D", "E"]
            .into_iter()
            .map(str::to_string)
            .collect()
    );
    assert!(depth_two.nodes.iter().any(|node| matches!(
        node,
        FrameRecallNode::Frame { id, lifecycle, .. }
            if id == "A" && lifecycle == "retiring"
    )));
    let descendants = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "recall-graph-context".to_string(),
            frame_id: "A".to_string(),
            depth: 2,
            direction: FrameRecallDirection::Descendants,
            include_bodies: false,
            include_events: false,
            frames_only: false,
            max_nodes: 32,
            cursor: None,
            view_manifest: None,
        })
        .await
        .unwrap();
    assert_eq!(
        descendants
            .nodes
            .iter()
            .map(|node| match node {
                FrameRecallNode::Frame { id, .. } | FrameRecallNode::Event { id, .. } => {
                    id.as_str()
                }
            })
            .collect::<BTreeSet<_>>(),
        BTreeSet::from(["A", "C", "E"])
    );

    let first = engine
        .recall_frame_graph(request(2, 2, None))
        .await
        .unwrap();
    assert!(first.truncated);
    // Cursors belong to the persistent Context contract, not to one
    // process incarnation. A restart or another worker serving the next
    // page must preserve traversal continuity.
    let restarted = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);
    let search_cursor = RecallSearchCursor {
        context_id: "recall-graph-context".to_string(),
        normalized_query: "fact".to_string(),
        start_time: None,
        end_time: None,
        visibility_fingerprint: recall_context_visibility_fingerprint("recall-graph-context"),
        through_sequence: None,
        through_mind_version: None,
        event_visibility_snapshot: None,
        before_sequence: 42,
    };
    let encoded_search_cursor = engine.encode_recall_search_cursor(&search_cursor).unwrap();
    assert_eq!(
        restarted
            .decode_recall_search_cursor(&encoded_search_cursor)
            .unwrap(),
        search_cursor
    );
    let second = restarted
        .recall_frame_graph(request(2, 2, first.next_cursor.clone()))
        .await
        .unwrap();
    let third = engine
        .recall_frame_graph(request(2, 2, second.next_cursor.clone()))
        .await
        .unwrap();
    let paged = first
        .nodes
        .iter()
        .chain(&second.nodes)
        .chain(&third.nodes)
        .map(|node| match node {
            FrameRecallNode::Frame { id, .. } | FrameRecallNode::Event { id, .. } => id.clone(),
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(paged, ids);
    let mut tampered = first.next_cursor.unwrap();
    tampered.replace_range(0..1, if tampered.starts_with('0') { "1" } else { "0" });
    assert!(engine
        .recall_frame_graph(request(2, 2, Some(tampered)))
        .await
        .unwrap_err()
        .to_string()
        .contains("signature"));

    engine
        .apply_context_transaction(
            "recall-graph-context",
            "recall-graph-session",
            "(context-tx (base-version 2) (relate C related-to E) (relate E related-to C))",
        )
        .await
        .unwrap();
    let cyclic = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "recall-graph-context".to_string(),
            frame_id: "E".to_string(),
            depth: 4,
            direction: FrameRecallDirection::Both,
            include_bodies: false,
            include_events: false,
            frames_only: false,
            max_nodes: 128,
            cursor: None,
            view_manifest: None,
        })
        .await
        .unwrap();
    let cyclic_ids = cyclic
        .nodes
        .iter()
        .map(|node| match node {
            FrameRecallNode::Frame { id, .. } | FrameRecallNode::Event { id, .. } => id,
        })
        .collect::<HashSet<_>>();
    assert_eq!(
        cyclic_ids.len(),
        cyclic.nodes.len(),
        "cycles must not revisit nodes"
    );
}

#[tokio::test]
async fn model_frame_recall_fails_closed_when_mind_changes_after_the_view() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("frame-causal-view.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "frame-causal-context".to_string(),
            agent_id: "frame-causal-agent".to_string(),
            title: "Frame causal Context".to_string(),
        })
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);
    engine
        .apply_context_transaction(
            "frame-causal-context",
            "frame-causal-session",
            "(context-tx (base-version 0) (create A (fact before)))",
        )
        .await
        .unwrap();
    let view = engine
        .build_context_encoding(
            "frame-causal-context",
            "frame-causal-session",
            &HashSet::new(),
        )
        .await
        .unwrap();
    let manifest = ContextViewManifest::from_view(&view, std::iter::empty());
    engine
        .apply_context_transaction(
            "frame-causal-context",
            "frame-causal-session",
            "(context-tx (base-version 1) (create B (fact after)))",
        )
        .await
        .unwrap();

    let error = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "frame-causal-context".to_string(),
            frame_id: "A".to_string(),
            depth: 0,
            direction: FrameRecallDirection::Ancestors,
            include_bodies: true,
            include_events: false,
            frames_only: false,
            max_nodes: 32,
            cursor: None,
            view_manifest: Some(manifest),
        })
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("Mind changed after the physical Context View"));

    let current = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "frame-causal-context".to_string(),
            frame_id: "A".to_string(),
            depth: 0,
            direction: FrameRecallDirection::Ancestors,
            include_bodies: true,
            include_events: false,
            frames_only: false,
            max_nodes: 32,
            cursor: None,
            view_manifest: None,
        })
        .await
        .unwrap();
    assert_eq!(current.mind_version, 2);
}

#[tokio::test]
async fn stale_runtime_retirement_finalization_has_a_typed_retry_boundary() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            tmp.path()
                .join("frame-retirement-race.db")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "retirement-race-context".to_string(),
            agent_id: "retirement-race-agent".to_string(),
            title: "Retirement Race".to_string(),
        })
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>);
    engine
        .apply_context_transaction(
            "retirement-race-context",
            "retirement-race-session",
            "(context-tx (base-version 0) (create old-frame (fact old)))",
        )
        .await
        .unwrap();
    engine
        .apply_context_transaction(
            "retirement-race-context",
            "retirement-race-session",
            "(context-tx (base-version 1) (reason organize) (retire old-frame))",
        )
        .await
        .unwrap();
    engine
        .apply_context_transaction(
            "retirement-race-context",
            "retirement-race-session",
            "(context-tx (base-version 2) (create concurrent-frame (fact concurrent)))",
        )
        .await
        .unwrap();

    let error = engine
        .apply_context_transaction_authorized(
            "retirement-race-context",
            "retirement-race-session",
            "(context-tx (base-version 2) (reason runtime) (finalize-retirement old-frame 2 1 8))",
            ContextTransactionAuthority {
                acting_principal_id: None,
                allow_runtime_lifecycle_ops: true,
                require_exact_base_version: true,
                causally_protected_ids: &BTreeSet::new(),
                transaction_id: None,
                attribution: None,
            },
        )
        .await
        .unwrap_err();
    assert!(
        error
            .downcast_ref::<RuntimeContextVersionConflict>()
            .is_some(),
        "Runtime maintenance must distinguish a moving Context from semantic corruption: {error}"
    );
}

#[tokio::test]
async fn frame_retirement_uses_cognitive_ticks_and_successor_fast_path() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("frame-retirement.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "retirement-context".to_string(),
            agent_id: "retirement-agent".to_string(),
            title: "Retirement Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "retirement-session".to_string(),
            agent_id: "retirement-agent".to_string(),
            context_id: "retirement-context".to_string(),
            parent_session_id: None,
            title: "Retirement Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut config = OrchestratorConfig::default();
    const COOLING: u64 = 3;
    config.frame_retirement.cooling_ticks = COOLING;
    let engine = ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config)
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
        .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
        .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>)
        .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
        .with_cognitive_clock_store(Arc::clone(&store) as Arc<dyn CognitiveClockStore>);

    engine
        .apply_context_transaction(
            "retirement-context",
            "retirement-session",
            "(context-tx (base-version 0) (create recent-memory (fact recent)))",
        )
        .await
        .unwrap();
    let requested = engine
        .apply_context_transaction(
            "retirement-context",
            "retirement-session",
            "(context-tx (base-version 1) (reason organize) (retire recent-memory))",
        )
        .await
        .unwrap();
    assert!(requested
        .changes
        .iter()
        .any(|change| change.operation == "retire-frame-requested"));
    let requested_effect = requested
        .changes
        .iter()
        .find(|change| change.operation == "retire-frame-requested")
        .and_then(|change| change.token_effect.as_ref())
        .expect("ordinary Frame retirement must report a per-item estimate");
    assert_eq!(requested_effect.estimated_immediate_relief, 0);
    assert!(requested_effect.estimated_eventual_relief > 0);
    let state = engine
        .load_current_mind("retirement-context", None)
        .await
        .unwrap();
    assert!(state.retiring.contains_key("recent-memory"));
    assert!(!state.retired.contains("recent-memory"));

    let mut cooling_mind = None;
    for tick in 1..=COOLING {
        let event_id = format!("retirement-signal-{tick}");
        let root_turn_id = format!("retirement-root-{tick}");
        store
            .append(Event::new(
                event_id.clone(),
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                serde_json::json!({
                    "context_id": "retirement-context",
                    "session_id": "retirement-session",
                    "root_turn_id": root_turn_id,
                    "text": format!("new fact {tick}")
                })
                .as_object()
                .unwrap()
                .clone(),
            ))
            .await
            .unwrap();
        let sequence = store
            .query(QueryFilter {
                event_id: Some(event_id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()[0]
            .sequence
            .unwrap();
        let thread_id = format!("retirement-thread-{tick}");
        store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: thread_id.clone(),
                agent_id: "retirement-agent".to_string(),
                context_id: "retirement-context".to_string(),
                session_id: "retirement-session".to_string(),
                initiating_principal_id: None,
                root_turn_id: root_turn_id.clone(),
                kind: crate::memory::ThreadKind::DialogueTurn,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        let activation = store
            .claim_thread_signal_batch(
                crate::memory::NewThreadSignal {
                    id: format!("retirement-mail-{tick}"),
                    thread_id,
                    thread_generation: 1,
                    event_id: event_id.clone(),
                    principal_id: None,
                    sequence,
                    kind: "chat/user_message".to_string(),
                    parent_activation_id: None,
                },
                crate::memory::NewThreadActivation {
                    id: format!("retirement-activation-{tick}"),
                    agent_id: "retirement-agent".to_string(),
                    context_id: "retirement-context".to_string(),
                    session_id: "retirement-session".to_string(),
                    initiating_principal_id: None,
                    trigger_event_id: event_id,
                    trigger_sequence: sequence,
                    trigger_kind: "chat/user_message".to_string(),
                    parent_activation_id: None,
                    root_turn_id,
                },
                32,
            )
            .await
            .unwrap()
            .unwrap();
        let view = engine
            .build_context_encoding("retirement-context", "retirement-session", &HashSet::new())
            .await
            .unwrap();
        assert_eq!(view.cognitive_clock.tick, tick);
        let encoded = parse(&view.sexpr).unwrap();
        assert_eq!(
            encoded.get_path(&["kernel", "cognitive-clock", "tick"]),
            Some(&SExpr::Atom(tick.to_string()))
        );
        let mind = encoded.get_path(&["mind"]).unwrap();
        if tick < COOLING {
            assert!(view.state.retiring.contains_key("recent-memory"));
            let lifecycle = encoded.get_path(&["mind", "frame", "lifecycle"]).unwrap();
            assert_eq!(lifecycle.get_path(&["state"]), Some(&atom("retiring")));
            assert_eq!(lifecycle.get_path(&["requested-at-tick"]), Some(&atom("0")));
            assert_eq!(
                lifecycle.get_path(&["eligible-at-tick"]),
                Some(&atom(COOLING.to_string()))
            );
            assert_eq!(lifecycle.get_path(&["reason"]), Some(&atom("organize")));
            assert!(lifecycle.get_path(&["remaining-ticks"]).is_none());
            assert_eq!(cooling_mind.get_or_insert_with(|| mind.clone()), mind);
        } else {
            assert_ne!(cooling_mind.as_ref(), Some(mind));
            assert!(!view.state.retiring.contains_key("recent-memory"));
            assert!(view.state.retired.contains("recent-memory"));
        }
        let completed = store
            .update_thread_activation(
                &activation.id,
                activation.revision,
                crate::memory::ThreadActivationStatus::Succeeded,
                None,
                None,
                None,
            )
            .await
            .unwrap();
        assert!(matches!(
            completed,
            crate::memory::ThreadActivationMutation::Updated(_)
        ));
    }

    engine
        .apply_context_transaction(
            "retirement-context",
            "retirement-session",
            "(context-tx (base-version 3) (create case-a (fact a)))",
        )
        .await
        .unwrap();
    let consolidated = engine
        .apply_context_transaction(
            "retirement-context",
            "retirement-session",
            "(context-tx (base-version 4) (reason consolidate) (derive general-model (from case-a) (knowledge general)) (relate general-model supersedes case-a) (retire case-a))",
        )
        .await
        .unwrap();
    let state = engine
        .load_current_mind("retirement-context", None)
        .await
        .unwrap();
    assert!(state.retired.contains("case-a"));
    assert!(!state.retiring.contains_key("case-a"));
    assert!(consolidated.changes.iter().any(|change| {
        change.operation == "retire-frame-finalized"
            && change
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("general-model"))
    }));
    let consolidated_effect = consolidated
        .changes
        .iter()
        .find(|change| change.operation == "retire-frame-finalized" && change.target == "case-a")
        .and_then(|change| change.token_effect.as_ref())
        .expect("successor retirement must report its source Frame relief");
    assert!(consolidated_effect.estimated_immediate_relief > 0);
    assert_eq!(consolidated_effect.estimated_eventual_relief, 0);
}

#[tokio::test]
async fn resident_commit_reuses_verified_roots_and_cold_load_revalidates() {
    use crate::context_ast::HASHED_COLLECTIONS;
    use crate::context_store::context_state_commitment;

    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("mind-roots.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let id = "mind-roots";
    store
        .create_test_context(NewCognitiveContext {
            id: id.into(),
            agent_id: "agent".into(),
            title: "Test".into(),
        })
        .await
        .unwrap();
    let engine = ContextEngine::new(store.clone(), OrchestratorConfig::default())
        .with_context_store(store.clone());
    engine
        .apply_context_transaction_strict(
            id,
            id,
            "(context-tx (base-version 0) (create f (fact first)))",
        )
        .await
        .unwrap();
    let before = engine.resident_context_state_entry(id).unwrap();
    let proof = before.commitment.as_ref().unwrap();
    assert_eq!(**proof, context_state_commitment(&before.state).unwrap());
    HASHED_COLLECTIONS.set(0);
    engine
        .apply_context_transaction_strict(
            id,
            id,
            "(context-tx (base-version 1) (revise f (fact second)))",
        )
        .await
        .unwrap();
    assert_eq!(HASHED_COLLECTIONS.get(), 1);
    let after = engine.resident_context_state_entry(id).unwrap();
    assert_eq!(
        after.commitment.as_deref(),
        Some(&context_state_commitment(&after.state).unwrap())
    );
    assert_eq!(before.state.version, 1);
    assert_eq!(after.state.version, 2);
    engine.invalidate_cached_context_state(id);
    let mut corrupt = store.get_context_state(id).await.unwrap().unwrap();
    corrupt.state.frames[0].body = "(fact corrupt)".into();
    assert!(engine.cache_validated_record(id, corrupt).is_err());
    assert!(engine.resident_context_state_entry(id).is_none());
    HASHED_COLLECTIONS.set(0);
    let loaded = engine.load_current_mind_arc(id, None).await.unwrap();
    assert!(HASHED_COLLECTIONS.get() >= 7);
    assert_eq!(loaded, after.state);
    assert_eq!(
        engine.resident_context_state_entry(id).unwrap().commitment,
        after.commitment
    );
    assert!(engine.audit_mind_projection(id).await.unwrap().matches);
}

#[tokio::test]
async fn committed_mind_survives_engine_restart_and_observation_retirement() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("context-persistence.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    let session_id = "persistent-session";
    store
        .create_test_context(NewCognitiveContext {
            id: session_id.to_string(),
            agent_id: "persistent-agent".to_string(),
            title: "Persistent Context".to_string(),
        })
        .await
        .unwrap();
    store
        .append(Event::new(
            "event:constraint".to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            vec![
                ("context_id".to_string(), json!(session_id)),
                ("session_id".to_string(), json!(session_id)),
                ("text".to_string(), json!("Never lose this constraint")),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();

    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>);
    let before = engine
        .build_context_encoding(session_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(
        before
            .observations
            .iter()
            .map(|observation| observation.id.as_str())
            .collect::<Vec<_>>(),
        vec!["event:constraint"]
    );
    let committed = engine
        .apply_context_transaction(
            session_id,
            session_id,
            r#"(context-tx
                (base-version 0)
                (reason "由原始用户消息形成持久约束")
                (derive durable-constraint (from event:constraint)
                    (constraint "Never lose this constraint"))
                (protect durable-constraint)
                (retire event:constraint))"#,
        )
        .await
        .unwrap();
    let retired_observation_effect = committed
        .changes
        .iter()
        .find(|change| change.operation == "retire" && change.target == "event:constraint")
        .and_then(|change| change.token_effect.as_ref())
        .expect("Observation retirement must report immediate per-item relief");
    assert!(retired_observation_effect.estimated_immediate_relief > 0);
    assert_eq!(retired_observation_effect.estimated_eventual_relief, 0);

    let restarted = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>);
    let view = restarted
        .build_context_encoding(session_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(view.state.version, 1);
    assert_eq!(view.state.frames[0].id, "durable-constraint");
    assert!(view.state.protected.contains("durable-constraint"));
    assert!(view.observations.is_empty());
    assert!(restarted
        .find_event(session_id, "event:constraint")
        .await
        .unwrap()
        .is_some());
    assert!(
        restarted
            .audit_mind_projection(session_id)
            .await
            .unwrap()
            .matches
    );
}

#[tokio::test]
async fn mind_update_and_session_retirement_commit_atomically_and_message_restores_once() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("session-attention.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    store
        .create_agent_bundle(
            NewAgent {
                id: "attention-agent".to_string(),
                title: "Attention Agent".to_string(),
                root_context_id: "attention-context".to_string(),
            },
            NewCognitiveContext {
                id: "attention-context".to_string(),
                agent_id: "attention-agent".to_string(),
                title: "Attention Context".to_string(),
            },
            NewSession {
                id: "session-current".to_string(),
                agent_id: "attention-agent".to_string(),
                context_id: "attention-context".to_string(),
                parent_session_id: None,
                title: "Current".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    for id in ["session-b", "session-c"] {
        store
            .create_session(NewSession {
                id: id.to_string(),
                agent_id: "attention-agent".to_string(),
                context_id: "attention-context".to_string(),
                parent_session_id: None,
                title: id.to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }
    store
        .ensure_principal(NewPrincipal {
            id: "principal-attention".to_string(),
            provider_id: "context-test".to_string(),
            assurance: "test".to_string(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .bind_session_principal("session-b", "principal-attention")
        .await
        .unwrap();
    store
        .append(Event::new(
            "attention-evidence".to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            vec![
                ("context_id".to_string(), json!("attention-context")),
                ("session_id".to_string(), json!("session-b")),
                ("text".to_string(), json!("reusable evidence")),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>);
    engine
        .apply_context_transaction(
            "attention-context",
            "session-current",
            r#"(context-tx
                (base-version 0)
                (reason "保留共享经验并释放两个陈旧会话")
                (derive shared-experience (from attention-evidence)
                    (lesson "reusable evidence"))
                (retire-session session-b session-c))"#,
        )
        .await
        .unwrap();

    assert_eq!(engine.mind_version("attention-context").await.unwrap(), 1);
    assert_eq!(
        engine
            .find_frame("attention-context", "shared-experience")
            .await
            .unwrap()
            .unwrap()
            .id,
        "shared-experience"
    );
    for id in ["session-b", "session-c"] {
        let session = store.get_session(id).await.unwrap().unwrap();
        assert_eq!(session.attention_state, SessionAttentionState::Retired);
        assert_eq!(session.attention_revision, 1);
    }

    let message = Event::new(
        "restoring-message".to_string(),
        "User".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        vec![
            ("context_id".to_string(), json!("attention-context")),
            ("session_id".to_string(), json!("session-b")),
            ("principal_id".to_string(), json!("principal-attention")),
            ("text".to_string(), json!("I am back")),
        ]
        .into_iter()
        .collect(),
    );
    store
        .claim_message(
            "session-b",
            "client-restore-1",
            &message,
            crate::memory::MessageDispatchMode::FollowUp,
        )
        .await
        .unwrap();
    store
        .claim_message(
            "session-b",
            "client-restore-1",
            &message,
            crate::memory::MessageDispatchMode::FollowUp,
        )
        .await
        .unwrap();
    let restored = store.get_session("session-b").await.unwrap().unwrap();
    assert_eq!(restored.attention_state, SessionAttentionState::Active);
    assert_eq!(restored.attention_revision, 2);
    let restore_events = store
        .query(QueryFilter {
            context_id: Some("attention-context".to_string()),
            topic: Some("runtime/session_restored".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(restore_events.len(), 1);
}

#[tokio::test]
async fn mind_projection_audit_retries_a_concurrent_commit_between_independent_reads() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("context-audit-race.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "audit-race-context".to_string(),
            agent_id: "audit-race-agent".to_string(),
            title: "Audit Race".to_string(),
        })
        .await
        .unwrap();
    let writer = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>);
    writer
        .apply_context_transaction(
            "audit-race-context",
            "audit-race-writer",
            "(context-tx (base-version 0) (create before-audit (fact initial)))",
        )
        .await
        .unwrap();

    let racing_store = Arc::new(AuditRaceEventStore {
        inner: Arc::clone(&store),
        inject_once: AtomicBool::new(false),
    });
    let auditor = ContextEngine::new(
        Arc::clone(&racing_store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>);
    let audit = auditor
        .audit_mind_projection("audit-race-context")
        .await
        .unwrap();
    assert!(audit.matches, "{audit:?}");
    assert_eq!(audit.replayed_event_revision, 2);
    assert_eq!(audit.projection_revision, Some(2));
}

#[tokio::test]
async fn context_lock_registry_reclaims_high_churn_context_ids() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("context-lock-churn.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    );
    for index in 0..1_000 {
        let guard = engine
            .lock_context(&format!("transient-context-{index}"))
            .await;
        drop(guard);
    }
    assert!(
        engine.context_locks.is_empty(),
        "completed Contexts must not remain in the process-local lock registry"
    );
}

#[tokio::test]
async fn concurrent_disjoint_frame_transactions_rebase_across_engines() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("context-concurrency.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "shared-context".to_string(),
            agent_id: "shared-agent".to_string(),
            title: "Shared Context".to_string(),
        })
        .await
        .unwrap();
    let engine_left = Arc::new(
        ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )
        .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
        .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases),
    );
    let engine_right = Arc::new(
        ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )
        .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
        .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases),
    );

    let left = {
        let engine = Arc::clone(&engine_left);
        tokio::spawn(async move {
            engine
                .apply_context_transaction(
                    "shared-context",
                    "session-left",
                    "(context-tx (base-version 0) (create left (note left)))",
                )
                .await
        })
    };
    let right = {
        let engine = Arc::clone(&engine_right);
        tokio::spawn(async move {
            engine
                .apply_context_transaction(
                    "shared-context",
                    "session-right",
                    "(context-tx (base-version 0) (create right (note right)))",
                )
                .await
        })
    };

    let outcomes = [left.await.unwrap(), right.await.unwrap()];
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 2);
    assert_eq!(outcomes.iter().filter(|result| result.is_err()).count(), 0);
    let view = engine_left
        .build_context_encoding("shared-context", "session-left", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(view.state.version, 2);
    assert_eq!(view.state.frames.len(), 2);
    assert!(view.state.frames.iter().any(|frame| frame.id == "left"));
    assert!(view.state.frames.iter().any(|frame| frame.id == "right"));
    let left_metrics = engine_left.capacity_metrics();
    let right_metrics = engine_right.capacity_metrics();
    assert_eq!(
        left_metrics.context_transactions_total + right_metrics.context_transactions_total,
        2
    );
    assert_eq!(
        left_metrics.context_commits_total + right_metrics.context_commits_total,
        2
    );
    assert_eq!(
        left_metrics.context_tx_conflicts_total + right_metrics.context_tx_conflicts_total,
        1
    );
    assert_eq!(
        left_metrics.context_tx_auto_rebases_total + right_metrics.context_tx_auto_rebases_total,
        1
    );
    assert!(left_metrics.mind_projection_loads_total >= 2);
    assert!(
        engine_left
            .audit_mind_projection("shared-context")
            .await
            .unwrap()
            .matches
    );
}

#[tokio::test]
async fn eight_concurrent_lifecycle_transactions_converge_on_disjoint_targets() {
    const WRITERS: usize = 8;

    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            tmp.path()
                .join("context-lifecycle-writers.db")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "lifecycle-writers-context".to_string(),
            agent_id: "lifecycle-writers-agent".to_string(),
            title: "Lifecycle Writers Context".to_string(),
        })
        .await
        .unwrap();
    let bootstrap = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases);
    let creates = (0..WRITERS)
        .map(|index| format!("(create frame-{index} (fact {index}))"))
        .collect::<Vec<_>>()
        .join(" ");
    bootstrap
        .apply_context_transaction(
            "lifecycle-writers-context",
            "bootstrap-session",
            &format!("(context-tx (base-version 0) {creates})"),
        )
        .await
        .unwrap();

    let mut handles = Vec::with_capacity(WRITERS);
    for index in 0..WRITERS {
        let engine = ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )
        .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
        .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases);
        handles.push(tokio::spawn(async move {
            engine
                .apply_context_transaction(
                    "lifecycle-writers-context",
                    &format!("session-{index}"),
                    &format!("(context-tx (base-version 1) (protect frame-{index}))"),
                )
                .await
        }));
    }

    for handle in handles {
        handle.await.unwrap().unwrap();
    }
    let state = bootstrap
        .load_current_mind("lifecycle-writers-context", None)
        .await
        .unwrap();
    assert_eq!(state.version, 1 + WRITERS as u64);
    assert_eq!(state.protected.len(), WRITERS);
    assert_eq!(state.mutation_clocks.lifecycle_versions.len(), WRITERS);
    assert!(
        bootstrap
            .audit_mind_projection("lifecycle-writers-context")
            .await
            .unwrap()
            .matches
    );
}

#[tokio::test]
async fn many_concurrent_disjoint_frame_transactions_converge_without_model_retries() {
    const WRITERS: usize = 12;

    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("context-many-writers.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "many-writers-context".to_string(),
            agent_id: "many-writers-agent".to_string(),
            title: "Many Writers Context".to_string(),
        })
        .await
        .unwrap();

    let mut handles = Vec::with_capacity(WRITERS);
    for index in 0..WRITERS {
        let engine = Arc::new(
            ContextEngine::new(
                Arc::clone(&store) as Arc<dyn EventStore>,
                OrchestratorConfig::default(),
            )
            .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
            .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases),
        );
        handles.push(tokio::spawn(async move {
            engine
                .apply_context_transaction(
                    "many-writers-context",
                    &format!("session-{index}"),
                    &format!(
                        "(context-tx (base-version 0) (create frame-{index} (writer {index})))"
                    ),
                )
                .await
        }));
    }

    for handle in handles {
        handle.await.unwrap().unwrap();
    }
    let verifier = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>);
    let view = verifier
        .build_context_encoding("many-writers-context", "session-0", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(view.state.version, WRITERS as u64);
    assert_eq!(view.state.frames.len(), WRITERS);
    assert!(
        verifier
            .audit_mind_projection("many-writers-context")
            .await
            .unwrap()
            .matches
    );
}

#[tokio::test]
async fn mind_seed_inherits_cognition_without_parent_sessions_or_observations() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("context-mind-seed.db");
    let store = Arc::new(
        SqliteStore::new_with_config(
            db.to_str().unwrap(),
            &crate::config::SqliteStorageConfig::default(),
        )
        .await
        .unwrap(),
    );
    for context_id in ["seed-source", "seed-target"] {
        store
            .create_test_context(NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "seed-agent".to_string(),
                title: context_id.to_string(),
            })
            .await
            .unwrap();
    }
    for (session_id, context_id) in [
        ("seed-session-a", "seed-source"),
        ("seed-session-b", "seed-source"),
        ("seed-session-c", "seed-target"),
    ] {
        store
            .create_session(NewSession {
                id: session_id.to_string(),
                agent_id: "seed-agent".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }
    for (event_id, session_id, text) in [
        ("seed-event-a", "seed-session-a", "private A message"),
        ("seed-event-b", "seed-session-b", "private B message"),
    ] {
        store
            .append(Event::new(
                event_id.to_string(),
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                vec![
                    ("context_id".to_string(), json!("seed-source")),
                    ("session_id".to_string(), json!(session_id)),
                    ("text".to_string(), json!(text)),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
    }
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>);
    engine
        .apply_context_transaction(
            "seed-source",
            "seed-session-a",
            r#"(context-tx
                (base-version 0)
                (reason "建立可继承认知")
                (create stable-principle (rule verify-first))
                (derive evidence-frame (from seed-event-a) (finding alpha))
                (relate stable-principle supports evidence-frame)
                (protect stable-principle)
                (retire evidence-frame))"#,
        )
        .await
        .unwrap();
    let source_before_seed = engine
        .build_context_encoding("seed-source", "seed-session-a", &HashSet::new())
        .await
        .unwrap();
    let source_transactions = store
        .query(QueryFilter {
            context_id: Some("seed-source".to_string()),
            topic: Some("chat/context_tx_committed".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(source_transactions.len(), 1);
    assert!(!source_transactions[0].payload.contains_key("state_after"));
    assert!(source_transactions[0].payload.contains_key("before_hash"));
    assert!(source_transactions[0].payload.contains_key("after_hash"));
    assert!(source_before_seed
        .state
        .protected
        .contains("stable-principle"));
    assert!(source_before_seed
        .state
        .retiring
        .contains_key("evidence-frame"));
    assert!(project_mind_seed(&source_before_seed.state)
        .protected
        .contains("stable-principle"));
    assert!(project_mind_seed(&source_before_seed.state)
        .retiring
        .is_empty());

    let receipt = engine
        .seed_context_from_mind("seed-source", Some(1), "seed-target")
        .await
        .unwrap();
    assert_eq!(receipt.source_version, 1);
    assert_eq!(receipt.inherited_frames, 2);
    let seed_snapshot = store
        .get_latest_context_snapshot("seed-target")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(seed_snapshot.revision, 0);
    assert_eq!(seed_snapshot.state_hash, receipt.projected_hash);
    let target_events = engine.context_events("seed-target").await.unwrap();
    assert_eq!(target_events.len(), 1);
    let replayed_seed = load_mind_from_events(&target_events).unwrap();
    assert!(replayed_seed.protected.contains("stable-principle"));
    assert_eq!(
        target_events[0].payload["state_after"],
        json!(replayed_seed)
    );
    assert!(!target_events[0].payload.contains_key("projection_recipe"));
    assert!(!target_events[0].payload.contains_key("protected_aliases"));
    let mut legacy = target_events.clone();
    for field in [
        "source_state",
        "snapshot_hash",
        "projected_hash",
        "state_after",
    ] {
        let mut invalid = target_events.clone();
        invalid[0].payload.remove(field);
        assert!(load_mind_from_events(&invalid).is_err(), "missing {field}");
    }
    legacy[0]
        .payload
        .insert("state_after".into(), json!(MindState::default()));
    assert!(load_mind_from_events(&legacy).is_err());
    let child = engine
        .build_context_encoding("seed-target", "seed-session-c", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(child.state.version, 0);
    assert_eq!(child.sessions.len(), 1);
    assert_eq!(child.sessions[0].session.id, "seed-session-c");
    assert!(child.observations.is_empty());
    assert!(child.state.protected.contains("stable-principle"));
    assert!(!child.state.retired.contains("evidence-frame"));
    assert!(!child.state.retiring.contains_key("evidence-frame"));
    let inherited = child
        .state
        .frames
        .iter()
        .find(|frame| frame.id == "evidence-frame")
        .unwrap();
    assert!(inherited.sources.is_empty());

    engine
        .apply_context_transaction(
            "seed-target",
            "seed-session-c",
            "(context-tx (base-version 0) (create child-only (note isolated)))",
        )
        .await
        .unwrap();
    let parent = engine
        .build_context_encoding("seed-source", "seed-session-a", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(parent.state.version, 1);
    assert!(!parent
        .state
        .frames
        .iter()
        .any(|frame| frame.id == "child-only"));

    // Simulate a rebuildable Projection being deliberately removed while
    // retaining immutable Events and the latest Snapshot. A new
    // Runtime must install r1 from Snapshot@0 plus exactly one transaction.
    let maintenance_pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&db)
                .create_if_missing(false),
        )
        .await
        .unwrap();
    let mut maintenance = maintenance_pool.begin().await.unwrap();
    sqlx::query("DELETE FROM contextdb_contexts WHERE context_id = ?")
        .bind("seed-target")
        .execute(&mut *maintenance)
        .await
        .unwrap();
    maintenance.commit().await.unwrap();
    maintenance_pool.close().await;

    let restarted = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>);
    let restored = restarted
        .build_context_encoding("seed-target", "seed-session-c", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(restored.state.version, 1);
    assert!(restored
        .state
        .frames
        .iter()
        .any(|frame| frame.id == "child-only"));
    let incremental = restarted
        .recover_mind_from_latest_snapshot("seed-target")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(incremental.snapshot_revision, 0);
    assert_eq!(incremental.transactions_replayed, 1);
    assert_eq!(incremental.state, restored.state);
    let audit = restarted
        .audit_mind_projection("seed-target")
        .await
        .unwrap();
    assert!(audit.matches);
    assert_eq!(audit.snapshot_revision, Some(0));
    assert_eq!(audit.incremental_transactions_scanned, Some(1));
    assert_eq!(audit.incremental_matches, Some(true));
}

#[tokio::test]
async fn delegation_seed_copies_only_active_session_projection() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            tmp.path()
                .join("delegation-active-projection.db")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "projection-agent".to_string(),
                title: "Projection Agent".to_string(),
                root_context_id: "projection-parent".to_string(),
            },
            NewCognitiveContext {
                id: "projection-parent".to_string(),
                agent_id: "projection-agent".to_string(),
                title: "Projection Parent".to_string(),
            },
            NewSession {
                id: "projection-parent-session".to_string(),
                agent_id: "projection-agent".to_string(),
                context_id: "projection-parent".to_string(),
                parent_session_id: None,
                title: "Projection Parent Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();

    let observations = (0..180)
        .map(|index| EventAppend {
            event: Event::new(
                format!("projection-observation-{index:03}"),
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                vec![
                    ("context_id".to_string(), json!("projection-parent")),
                    ("session_id".to_string(), json!("projection-parent-session")),
                    ("text".to_string(), json!(format!("message {index:03}"))),
                ]
                .into_iter()
                .collect(),
            ),
        })
        .collect::<Vec<_>>();
    store.append_batch(observations).await.unwrap();

    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>);
    let mut retirement = String::from(
        "(context-tx (base-version 0) (reason \"retire old projection observations\")",
    );
    for index in 0..90 {
        retirement.push_str(&format!(" (retire projection-observation-{index:03})"));
    }
    retirement.push_str(" (protect projection-observation-090))");
    engine
        .apply_context_transaction(
            "projection-parent",
            "projection-parent-session",
            &retirement,
        )
        .await
        .unwrap();

    let parent = engine
        .build_context_projection(
            "projection-parent",
            "projection-parent-session",
            &HashSet::new(),
        )
        .await
        .unwrap();
    assert_eq!(parent.observations.len(), 90);
    assert_eq!(parent.pressure.active_observations, 90);

    let plan = engine
        .prepare_session_projection_seed(
            "projection-parent",
            "projection-parent-session",
            "projection-child",
            "projection-child-session",
            "Complete the delegated task.",
        )
        .await
        .unwrap();
    assert_eq!(plan.active_observations, 90);
    assert!(plan.inherited_estimated_tokens <= plan.source_estimated_tokens);
    assert!(plan.target_estimated_tokens < OrchestratorConfig::default().context_hard_token_limit);
    let protected_child_id = plan
        .protected_event_id_map
        .get("projection-observation-090")
        .cloned()
        .expect("protected active observation must be remapped");

    store
        .create_test_context(NewCognitiveContext {
            id: "projection-child".to_string(),
            agent_id: "projection-agent".to_string(),
            title: "Projection Child".to_string(),
        })
        .await
        .unwrap();
    engine
        .seed_context_from_mind_with_session_projection(
            "projection-parent",
            Some(1),
            "projection-child",
            &plan,
        )
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "projection-child-session".to_string(),
            agent_id: "projection-agent".to_string(),
            context_id: "projection-child".to_string(),
            parent_session_id: None,
            title: "Projection Child Session".to_string(),
            mount_kind: SessionMountKind::DelegationProjection,
        })
        .await
        .unwrap();
    assert_eq!(
        engine
            .import_prepared_session_projection(plan)
            .await
            .unwrap(),
        90
    );

    let child = engine
        .build_context_projection(
            "projection-child",
            "projection-child-session",
            &HashSet::new(),
        )
        .await
        .unwrap();
    assert_eq!(child.observations.len(), 90);
    assert_eq!(child.pressure.active_observations, 90);
    assert!(child.state.protected.contains(&protected_child_id));
    let mut history = engine.context_events("projection-child").await.unwrap();
    assert_eq!(load_mind_from_events(&history).unwrap(), child.state);
    history.retain(|event| event.id != protected_child_id);
    assert!(load_mind_from_events(&history).is_err());
    assert!(child.observations.iter().all(|observation| {
        observation
            .id
            .starts_with("context_projection_projection-child_")
    }));

    let constrained = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig {
            context_hard_token_limit: 2_000,
            context_maintenance_reserve_tokens: 200,
            ..OrchestratorConfig::default()
        },
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>);
    let oversized_instruction = "x".repeat(20_000);
    let error = constrained
        .prepare_session_projection_seed(
            "projection-parent",
            "projection-parent-session",
            "projection-rejected-child",
            "projection-rejected-session",
            &oversized_instruction,
        )
        .await
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("DELEGATION_CONTEXT_LIMIT_EXCEEDED"));
    assert!(store
        .get_context("projection-rejected-child")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn custom_survives_measurement_and_recovery_without_changing_empty_encoding() {
    use crate::context::{CustomKey, PutCustomCommand, ThreadCustomManifest};
    use crate::memory::CustomStore as _;

    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("rom-context.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let (agent, context, session, root) = ("rom-agent", "rom-context", "rom-session", "rom-root");
    store
        .create_agent_bundle(
            NewAgent {
                id: agent.into(),
                title: "Agent".into(),
                root_context_id: context.into(),
            },
            NewCognitiveContext {
                id: context.into(),
                agent_id: agent.into(),
                title: "Context".into(),
            },
            NewSession {
                id: session.into(),
                agent_id: agent.into(),
                context_id: context.into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    for index in 0..16 {
        store
            .append(Event::new(
                if index == 0 {
                    root.into()
                } else {
                    format!("rom-event-{index}")
                },
                "User".into(),
                TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                json!({"context_id":context,"session_id":session,"text":"x".repeat(400)})
                    .as_object()
                    .unwrap()
                    .clone(),
            ))
            .await
            .unwrap();
    }
    let thread_id = crate::memory::stable_thread_id(root);
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            id: thread_id.clone(),
            agent_id: agent.into(),
            context_id: context.into(),
            session_id: session.into(),
            initiating_principal_id: None,
            root_turn_id: root.into(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
            model_alias: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    let activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "rom-activation".into(),
            agent_id: agent.into(),
            context_id: context.into(),
            session_id: session.into(),
            initiating_principal_id: None,
            trigger_event_id: root.into(),
            trigger_sequence: 1,
            trigger_kind: "chat/user_message".into(),
            parent_activation_id: None,
            root_turn_id: root.into(),
        })
        .await
        .unwrap();
    let mut engine = ContextEngine::new(
        store.clone() as Arc<dyn EventStore>,
        OrchestratorConfig {
            context_soft_token_limit: 100,
            context_hard_token_limit: 200,
            context_maintenance_reserve_tokens: 20,
            ..Default::default()
        },
    )
    .with_session_store(store.clone() as Arc<dyn SessionStore>);
    // Compare identical render inputs, rather than requiring asynchronous
    // Store operations and multiple encodings to finish in the same second.
    // This clock belongs only to this engine; concurrent tests keep theirs.
    const BEFORE_MIDNIGHT: &str = "2020-01-01T23:59:59+08:00";
    const AFTER_MIDNIGHT: &str = "2020-01-02T00:00:00+08:00";
    engine.capture_local_time = || crate::local_time::LocalTimeSnapshot {
        current: BEFORE_MIDNIGHT.parse().unwrap(),
        time_zone: "Asia/Shanghai".into(),
    };
    let mut view = engine
        .build_context_encoding_for_activation(context, &activation, &HashSet::new())
        .await
        .unwrap();
    let legacy = view.sexpr.clone();
    assert_eq!(
        parse(&legacy)
            .unwrap()
            .get_path(&["evaluation-environment", "local-time", "current"]),
        Some(&SExpr::Atom(BEFORE_MIDNIGHT.into())),
    );
    engine
        .mount_thread_custom(
            &mut view,
            ThreadCustomManifest {
                thread_id: thread_id.clone(),
                agent_id: agent.into(),
                initiating_principal_id: None,
                manifest_hash: crate::context::manifest_hash(&[]),
                compiler_hash: crate::context::compiler_hash(),
                bound_at: chrono::Utc::now(),
                entries: vec![],
            },
        )
        .await
        .unwrap();
    assert_eq!(
        view.sexpr, legacy,
        "Empty Custom must preserve Context bytes"
    );
    assert!(view.custom.is_none());

    store
        .put_custom(
            PutCustomCommand {
                command_id: "rom-context-create".into(),
                expected_revision: 0,
                key: CustomKey {
                    agent_id: agent.into(),
                    namespace: "example.agent".into(),
                    principal_scope: None,
                },
                schema_tag: "example/v1".into(),
                body_sexpr: "(factory (public-name Nora))".into(),
                authoring_state_sexpr: None,
                enabled: true,
            },
            "trusted-host",
        )
        .await
        .unwrap();
    let mut manifest = store.bind_thread_custom(&thread_id).await.unwrap();
    manifest.entries[0].canonical_authoring_state =
        Some("(editor (custom DO_NOT_PROJECT_EDITOR_TEXT))".into());
    let stable_rom = manifest.context_custom().unwrap().unwrap().to_string();
    engine
        .mount_thread_custom(&mut view, manifest.clone())
        .await
        .unwrap();
    let projected = serde_json::to_string(&view).unwrap();
    assert!(!projected.contains("DO_NOT_PROJECT_EDITOR_TEXT"));
    assert!(!projected.contains("canonical_authoring_state"));
    manifest = manifest.without_authoring_state();
    assert!(view.sexpr.contains(&stable_rom));
    let protocol_position = view.sexpr.find("(protocol ").unwrap();
    let rom_position = view.sexpr.find("(custom ").unwrap();
    let evaluation_position = view.sexpr.find("(evaluation-profile ").unwrap();
    assert!(protocol_position < rom_position && rom_position < evaluation_position);
    // The same Context rebuilt for an already-bound legacy Thread keeps
    // its old encoding byte-for-byte, including the legacy root label.
    let mut historical = manifest.clone();
    historical.compiler_hash = crate::context::legacy_compiler_hash();
    historical.manifest_hash = crate::context::legacy_manifest_hash(&historical.entries);
    let mut historical_view = view.clone();
    engine
        .mount_thread_custom(&mut historical_view, historical)
        .await
        .unwrap();
    assert_eq!(
        historical_view.sexpr,
        view.sexpr.replacen("(custom ", "(agent-rom ", 1),
    );
    // A previously serialized view remains readable under the new field name.
    let mut historical_json = serde_json::to_value(&historical_view).unwrap();
    let fields = historical_json.as_object_mut().unwrap();
    let old_custom = fields.remove("custom").unwrap();
    fields.insert("agent_rom".into(), old_custom);
    let restored: ContextView = serde_json::from_value(historical_json).unwrap();
    assert_eq!(restored.custom, historical_view.custom);
    assert_eq!(restored.sexpr, historical_view.sexpr);
    let unchanged_mind = view.state.clone();
    engine
        .apply_prompt_token_count(
            &mut view,
            &crate::llm::PromptTokenCount {
                tokens: 10000,
                source: "test-exact".into(),
                model: "test-model".into(),
                accuracy: crate::llm::PromptTokenAccuracy::Exact,
                base_estimate_tokens: 10000,
                calibration_key: None,
                calibration_shape: None,
            },
        )
        .await
        .unwrap();
    assert!(view.sexpr.contains(&stable_rom));
    assert_eq!(view.pressure.level, "critical");
    engine.apply_critical_maintenance_projection(&mut view, 3, 128);
    assert!(view.sexpr.contains(&stable_rom));
    engine.apply_safety_refusal_recovery_projection(&mut view, 1, 64);
    assert!(view.sexpr.contains(&stable_rom));
    assert_eq!(view.custom, Some(manifest));
    assert_eq!(
        view.state, unchanged_mind,
        "Custom rendering must not mutate Mind"
    );
    // A later render still refreshes the real clock dependency. Crossing a
    // second/day is deterministic and cannot change any other Context byte.
    let before = view.sexpr.clone();
    assert_eq!(before.matches(BEFORE_MIDNIGHT).count(), 1);
    engine.capture_local_time = || crate::local_time::LocalTimeSnapshot {
        current: AFTER_MIDNIGHT.parse().unwrap(),
        time_zone: "Asia/Shanghai".into(),
    };
    engine.rerender_context_view(&mut view);
    assert_eq!(
        view.sexpr,
        before.replacen(BEFORE_MIDNIGHT, AFTER_MIDNIGHT, 1)
    );
}

#[tokio::test]
async fn pressure_reports_all_active_observations_without_silent_trimming() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("context-pressure.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    let session_id = "pressure-session";
    // Mirror the production incident: concurrent work accumulated 542
    // active observations in one Session before the next evaluation.
    for index in 0..542 {
        store
            .append(Event::new(
                format!("event:{}", index),
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                vec![
                    ("session_id".to_string(), json!(session_id)),
                    ("text".to_string(), json!("x".repeat(200))),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
    }
    let config = OrchestratorConfig {
        context_soft_token_limit: 100,
        context_hard_token_limit: 200,
        context_maintenance_reserve_tokens: 20,
        ..OrchestratorConfig::default()
    };
    let engine = ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config);
    let mut view = engine
        .build_context_encoding(session_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(view.observations.len(), 542);
    assert_eq!(view.pressure.level, "critical");

    let full_pressure = view.pressure.clone();
    let (total, visible) = engine.apply_critical_maintenance_projection(&mut view, 3, 128);
    assert_eq!((total, visible), (542, 3));
    assert_eq!(
        view.observations
            .iter()
            .map(|observation| observation.sequence)
            .collect::<Vec<_>>(),
        vec![1, 2, 3],
        "recovery projection should expose the oldest maintenance candidates first"
    );
    assert!(view
        .observations
        .iter()
        .all(|observation| observation.visible_chars <= 128 && observation.retrievable));
    assert_eq!(
        view.pressure.estimated_tokens,
        full_pressure.estimated_tokens
    );
    assert_eq!(view.pressure.level, full_pressure.level);
    assert_eq!(view.pressure.active_observations, 542);

    let mut rebuilt = engine
        .build_context_encoding(session_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(
        rebuilt.observations.len(),
        542,
        "bounded recovery is a request projection and must not retire persisted Event observations"
    );

    let (total, visible) = engine.apply_safety_refusal_recovery_projection(&mut rebuilt, 3, 128);
    assert_eq!((total, visible), (542, 3));
    assert_eq!(
        rebuilt
            .observations
            .iter()
            .map(|observation| observation.sequence)
            .collect::<Vec<_>>(),
        vec![540, 541, 542],
        "empty-response recovery should keep the newest evidence instead of replaying the stale prefix"
    );
}

#[tokio::test]
async fn long_stateful_context_converges_across_projection_snapshot_replay_and_recall_rebuild() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("context-stateful-audit.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    let context_id = "context-stateful-audit";
    let session_id = "context-stateful-session";
    store
        .create_agent_bundle(
            NewAgent {
                id: "context-stateful-agent".to_string(),
                title: "Context Stateful Agent".to_string(),
                root_context_id: context_id.to_string(),
            },
            NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "context-stateful-agent".to_string(),
                title: "Context Stateful Audit".to_string(),
            },
            NewSession {
                id: session_id.to_string(),
                agent_id: "context-stateful-agent".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: "Context Stateful Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let observations = (0..12)
        .map(|index| {
            let id = format!("context-stateful-observation-{index:02}");
            EventAppend {
                event: Event::new(
                    id,
                    "User".to_string(),
                    TYPE_USER_MESSAGE.to_string(),
                    "chat/user_message".to_string(),
                    json!({
                        "context_id": context_id,
                        "session_id": session_id,
                        "text": format!("stateful observation {index:02}"),
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                ),
            }
        })
        .collect::<Vec<_>>();
    store.append_batch(observations).await.unwrap();

    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);

    engine
        .apply_context_transaction(
            context_id,
            session_id,
            "(context-tx (base-version 0) \
               (create stateful-frame-0 (stateful revision-1 frame-0)) \
               (create stateful-frame-1 (stateful revision-1 frame-1)) \
               (create stateful-frame-2 (stateful revision-1 frame-2)) \
               (derive stateful-evidence (from context-stateful-observation-00) \
                 (stateful evidence-root)))",
        )
        .await
        .unwrap();

    for target_version in 2_u64..=130 {
        let transaction = match target_version {
            20 => format!(
                "(context-tx (base-version {}) \
                   (relate stateful-frame-0 supports stateful-frame-1))",
                target_version - 1
            ),
            21 => format!(
                "(context-tx (base-version {}) (reason relation-corrected) \
                   (unrelate stateful-frame-0 supports stateful-frame-1))",
                target_version - 1
            ),
            32 => format!(
                "(context-tx (base-version {}) (checkpoint stateful-checkpoint-32))",
                target_version - 1
            ),
            40 => format!(
                "(context-tx (base-version {}) (protect stateful-frame-2))",
                target_version - 1
            ),
            41 => format!(
                "(context-tx (base-version {}) (reason protection-reviewed) \
                   (unprotect stateful-frame-2))",
                target_version - 1
            ),
            48 => format!(
                "(context-tx (base-version {}) (reason observation-consumed) \
                   (retire context-stateful-observation-03))",
                target_version - 1
            ),
            49 => format!(
                "(context-tx (base-version {}) \
                   (restore context-stateful-observation-03))",
                target_version - 1
            ),
            64 => format!(
                "(context-tx (base-version {}) (checkpoint stateful-checkpoint-64))",
                target_version - 1
            ),
            72 => format!(
                "(context-tx (base-version {}) (reason observation-compacted) \
                   (retire context-stateful-observation-07))",
                target_version - 1
            ),
            80 => format!(
                "(context-tx (base-version {}) (reason restore-known-good-mind) \
                   (rollback stateful-checkpoint-64))",
                target_version - 1
            ),
            96 => format!(
                "(context-tx (base-version {}) (checkpoint stateful-checkpoint-96))",
                target_version - 1
            ),
            _ => {
                let frame = target_version % 3;
                format!(
                    "(context-tx (base-version {}) \
                       (revise stateful-frame-{frame} \
                         (stateful revision-{target_version} frame-{frame})))",
                    target_version - 1
                )
            }
        };
        let commit = engine
            .apply_context_transaction(context_id, session_id, &transaction)
            .await
            .unwrap_or_else(|error| {
                panic!("version {target_version} failed for {transaction}: {error}")
            });
        assert_eq!(commit.after_version, target_version);

        if target_version.is_multiple_of(16) || target_version == 130 {
            let audit = engine.audit_mind_projection(context_id).await.unwrap();
            assert!(
                audit.matches,
                "audit at revision {target_version}: {audit:?}"
            );
            assert_eq!(audit.replayed_event_revision, target_version);
            assert_eq!(audit.projection_revision, Some(target_version));
        }
    }

    let before_restart = engine
        .build_context_projection(context_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(before_restart.state.version, 130);
    let active_observation_ids = store
        .query_session_projections(context_id, &[session_id.to_string()], true)
        .await
        .unwrap()
        .into_iter()
        .filter(crate::event::is_input_event)
        .map(|event| event.id)
        .collect::<BTreeSet<_>>();
    let expected_active_observation_ids = (0..12)
        .map(|index| format!("context-stateful-observation-{index:02}"))
        .filter(|id| !before_restart.state.retired.contains(id))
        .collect::<BTreeSet<_>>();
    assert_eq!(active_observation_ids, expected_active_observation_ids);

    loop {
        let batch = store
            .project_recall_outbox_batch("context-stateful-audit-worker", 64)
            .await
            .unwrap();
        if batch.claimed == 0 {
            break;
        }
    }
    let incremental_hits = store
        .search_recall_documents(context_id, "stateful", 100)
        .await
        .unwrap();
    let incremental_signature = incremental_hits
        .iter()
        .map(|hit| {
            (
                hit.document_kind.as_str().to_string(),
                hit.document_id.clone(),
                hit.revision,
                hit.retired,
                hit.updated_sequence,
                hit.preview.clone(),
            )
        })
        .collect::<BTreeSet<_>>();
    engine.rebuild_recall_index(context_id).await.unwrap();
    let rebuilt_hits = store
        .search_recall_documents(context_id, "stateful", 100)
        .await
        .unwrap();
    let rebuilt_signature = rebuilt_hits
        .iter()
        .map(|hit| {
            (
                hit.document_kind.as_str().to_string(),
                hit.document_id.clone(),
                hit.revision,
                hit.retired,
                hit.updated_sequence,
                hit.preview.clone(),
            )
        })
        .collect::<BTreeSet<_>>();
    assert!(
        incremental_signature == rebuilt_signature,
        "incremental-only={:?}; rebuilt-only={:?}",
        incremental_signature
            .difference(&rebuilt_signature)
            .take(12)
            .collect::<Vec<_>>(),
        rebuilt_signature
            .difference(&incremental_signature)
            .take(12)
            .collect::<Vec<_>>()
    );

    // Remove only rebuildable online state. Immutable Events and the
    // latest periodic/rollback Snapshot remain, so a fresh engine must
    // recover Snapshot + tail transactions to the identical Mind.
    let maintenance_pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&db)
                .create_if_missing(false),
        )
        .await
        .unwrap();
    let mut maintenance = maintenance_pool.begin().await.unwrap();
    sqlx::query("DELETE FROM contextdb_contexts WHERE context_id = ?")
        .bind(context_id)
        .execute(&mut *maintenance)
        .await
        .unwrap();
    maintenance.commit().await.unwrap();
    maintenance_pool.close().await;

    let restarted = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);
    let after_restart = restarted
        .build_context_projection(context_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(after_restart.state, before_restart.state);
    let recovered_audit = restarted.audit_mind_projection(context_id).await.unwrap();
    assert!(recovered_audit.matches, "{recovered_audit:?}");
    assert!(recovered_audit.snapshot_revision.is_some());
    assert!(
        recovered_audit
            .incremental_transactions_scanned
            .is_some_and(|count| count > 0),
        "the restart must exercise Snapshot + tail replay: {recovered_audit:?}"
    );
}

#[test]
fn target_access_is_derived_from_runtime_scopes_not_model_text() {
    let now = Utc::now();
    let target = ExecutionTargetRecord {
        id: "target-a".to_string(),
        revision: 1,
        owner_principal_id: Some("principal-a".to_string()),
        provider_node_id: Some("node-a".to_string()),
        kind: crate::memory::ExecutionTargetKind::EdgeNode,
        name: "Laptop".to_string(),
        status: crate::memory::ExecutionTargetStatus::Online,
        platform: Some("macos-arm64".to_string()),
        workspace_root: None,
        capabilities: vec!["exec".to_string()],
        metadata: serde_json::json!({}),
        policy_digest: "policy-a".to_string(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };
    let grant = ExecutionTargetAuthorizationRecord {
        id: "authorization-a".to_string(),
        revision: 1,
        target_id: target.id.clone(),
        owner_principal_id: "principal-a".to_string(),
        scope: ExecutionTargetAuthorizationScope::Thread,
        scope_id: "thread-a".to_string(),
        status: ExecutionTargetAuthorizationStatus::Active,
        created_at: now,
        updated_at: now,
        revoked_at: None,
        revoke_reason: None,
    };

    let allowed = execution_target_access_view(
        &target,
        std::slice::from_ref(&grant),
        Some("agent-a"),
        "context-a",
        Some("thread-a"),
    );
    assert_eq!(allowed.authorization_mode, "scoped_authorized");
    assert_eq!(
        allowed.matching_scopes,
        vec![ExecutionTargetAuthorizationScope::Thread]
    );

    let denied = execution_target_access_view(
        &target,
        &[grant],
        Some("agent-a"),
        "context-a",
        Some("thread-b"),
    );
    assert_eq!(denied.authorization_mode, "scoped_denied");
}

#[tokio::test]
async fn custom_guard_uses_exact_persisted_scope_even_when_current_thread_is_not_projected() {
    use crate::context::{CustomKey, PutCustomCommand};
    use crate::memory::{CustomStore as _, ThreadControlAction, ThreadMutation};

    let directory = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            directory
                .path()
                .join("custom-guard.sqlite")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    for (agent, context, session) in [
        ("guard-agent", "guard-context", "guard-session"),
        ("foreign-agent", "foreign-context", "foreign-session"),
    ] {
        store
            .create_agent_bundle(
                NewAgent {
                    id: agent.into(),
                    title: agent.into(),
                    root_context_id: context.into(),
                },
                NewCognitiveContext {
                    id: context.into(),
                    agent_id: agent.into(),
                    title: context.into(),
                },
                NewSession {
                    id: session.into(),
                    agent_id: agent.into(),
                    context_id: context.into(),
                    parent_session_id: None,
                    title: session.into(),
                    mount_kind: SessionMountKind::NewBlankContext,
                },
            )
            .await
            .unwrap();
    }
    for principal in ["guard-alice", "guard-bob"] {
        store
            .ensure_principal(NewPrincipal {
                id: principal.into(),
                provider_id: "test".into(),
                assurance: "verified".into(),
                display_name: None,
            })
            .await
            .unwrap();
    }
    store
        .put_custom(
            PutCustomCommand {
                command_id: "guard-profile".into(),
                expected_revision: 0,
                key: CustomKey {
                    agent_id: "guard-agent".into(),
                    namespace: "example.agent".into(),
                    principal_scope: None,
                },
                schema_tag: "example/v1".into(),
                body_sexpr: "(factory (name Echo))".into(),
                authoring_state_sexpr: None,
                enabled: true,
            },
            "trusted-test-host",
        )
        .await
        .unwrap();

    async fn new_activation(
        store: &SqliteStore,
        id: &str,
        root: &str,
        agent: &str,
        context: &str,
        session: &str,
        principal: Option<&str>,
    ) -> ThreadActivationRecord {
        let trigger = format!("trigger-{id}");
        store.append(Event::new(trigger.clone(), "Runtime-Scheduler".into(), TYPE_TOOL_OUTPUT.into(), "chat/schedule_due".into(),
            json!({"context_id":context,"session_id":session,"root_turn_id":root,"principal_id":principal,"text":"Read only fixture"}).as_object().unwrap().clone(),
        )).await.unwrap();
        let event = store
            .query(QueryFilter {
                event_id: Some(trigger.clone()),
                ..Default::default()
            })
            .await
            .unwrap()
            .pop()
            .unwrap();
        store
            .ensure_thread_activation(NewThreadActivation {
                id: id.into(),
                agent_id: agent.into(),
                context_id: context.into(),
                session_id: session.into(),
                initiating_principal_id: principal.map(str::to_owned),
                trigger_event_id: trigger,
                trigger_sequence: event.sequence.unwrap(),
                trigger_kind: "chat/schedule_due".into(),
                parent_activation_id: None,
                root_turn_id: root.into(),
            })
            .await
            .unwrap()
    }
    for (thread, root, principal) in [
        (
            "explicit-guard-thread",
            "scheduled_root_guard",
            Some("guard-alice"),
        ),
        (
            "foreign-guard-thread",
            "scheduled_root_foreign_guard",
            Some("guard-alice"),
        ),
        ("legacy-guard-thread", "scheduled_root_legacy_guard", None),
    ] {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                id: thread.into(),
                agent_id: "guard-agent".into(),
                context_id: "guard-context".into(),
                session_id: "guard-session".into(),
                initiating_principal_id: principal.map(str::to_owned),
                root_turn_id: root.into(),
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::legacy(),
                model_alias: None,
                reasoning_effort: None,
            })
            .await
            .unwrap();
    }
    let activation = new_activation(
        &store,
        "guard-activation",
        "scheduled_root_guard",
        "guard-agent",
        "guard-context",
        "guard-session",
        Some("guard-alice"),
    )
    .await;
    let legacy = new_activation(
        &store,
        "legacy-guard-activation",
        "scheduled_root_legacy_guard",
        "guard-agent",
        "guard-context",
        "guard-session",
        None,
    )
    .await;
    let engine = ContextEngine::new(
        store.clone() as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(store.clone() as Arc<dyn SessionStore>);
    let view = engine
        .build_context_encoding_for_activation("guard-context", &activation, &HashSet::new())
        .await
        .unwrap();
    let manifest = store
        .bind_thread_custom("explicit-guard-thread")
        .await
        .unwrap();
    assert_ne!(
        manifest.thread_id,
        crate::memory::stable_thread_id(&activation.root_turn_id)
    );
    let mut unprojected = view.clone();
    unprojected.threads.clear();
    engine
        .mount_thread_custom(&mut unprojected, manifest.clone())
        .await
        .unwrap();
    assert!(unprojected.sexpr.contains("(factory (name Echo))"));

    // Event attribution is not an additional grant. A legacy unbound
    // Principal can still mount only its real agent-scoped manifest.
    let mut legacy_view = engine
        .build_context_encoding_for_activation("guard-context", &legacy, &HashSet::new())
        .await
        .unwrap();
    legacy_view.activation.as_mut().unwrap().principal_id = Some("guard-bob".into());
    legacy_view.active_principal_id = Some("guard-bob".into());
    legacy_view.threads.clear();
    let legacy_manifest = store
        .bind_thread_custom("legacy-guard-thread")
        .await
        .unwrap();
    assert!(legacy_manifest.initiating_principal_id.is_none());
    assert!(legacy_manifest
        .entries
        .iter()
        .all(|entry| entry.key.principal_scope.is_none()));
    engine
        .mount_thread_custom(&mut legacy_view, legacy_manifest)
        .await
        .unwrap();

    let mut wrong_thread_view = view.clone();
    let wrong_thread_manifest = store
        .bind_thread_custom("foreign-guard-thread")
        .await
        .unwrap();
    assert!(engine
        .mount_thread_custom(&mut wrong_thread_view, wrong_thread_manifest)
        .await
        .is_err());
    assert_eq!(wrong_thread_view.sexpr, view.sexpr);
    assert!(wrong_thread_view.custom.is_none());
    for (field, agent, context, session, principal) in [
        (
            "agent",
            "foreign-agent",
            "guard-context",
            "guard-session",
            "guard-alice",
        ),
        (
            "context",
            "guard-agent",
            "foreign-context",
            "guard-session",
            "guard-alice",
        ),
        (
            "session",
            "guard-agent",
            "guard-context",
            "foreign-session",
            "guard-alice",
        ),
        (
            "principal",
            "guard-agent",
            "guard-context",
            "guard-session",
            "guard-bob",
        ),
    ] {
        // Intentionally crossed durable rows model an embedded caller's
        // mistaken route. They are isolated guard fixtures, not proof of
        // successful Runtime admission for an invalid identity.
        let crossed = new_activation(
            &store,
            &format!("crossed-{field}"),
            &activation.root_turn_id,
            agent,
            context,
            session,
            Some(principal),
        )
        .await;
        let mut crossed_view = view.clone();
        let focus = crossed_view.activation.as_mut().unwrap();
        focus.activation_id = crossed.id;
        focus.session_id = crossed.session_id;
        focus.principal_id = crossed.initiating_principal_id;
        focus.trigger_event_id = crossed.trigger_event_id;
        crossed_view.context_id = context.into();
        crossed_view.active_session_id = session.into();
        crossed_view.active_principal_id = Some(principal.into());
        assert!(
            engine
                .mount_thread_custom(&mut crossed_view, manifest.clone())
                .await
                .is_err(),
            "foreign persisted {field} must not mount"
        );
        assert_eq!(crossed_view.sexpr, view.sexpr);
        assert!(crossed_view.custom.is_none());
    }
    for field in [
        "context",
        "session",
        "principal",
        "trigger",
        "activation",
        "root",
    ] {
        let mut crossed_view = view.clone();
        match field {
            "context" => crossed_view.context_id = "foreign-context".into(),
            "session" => crossed_view.active_session_id = "foreign-session".into(),
            "principal" => crossed_view.active_principal_id = Some("guard-bob".into()),
            "trigger" => {
                crossed_view.activation.as_mut().unwrap().trigger_event_id =
                    "foreign-trigger".into()
            }
            "activation" => {
                crossed_view.activation.as_mut().unwrap().activation_id =
                    "missing-activation".into()
            }
            "root" => {
                crossed_view.activation.as_mut().unwrap().root_turn_id = "missing-root".into()
            }
            _ => unreachable!(),
        }
        assert!(
            engine
                .mount_thread_custom(&mut crossed_view, manifest.clone())
                .await
                .is_err(),
            "foreign projected {field} must fail closed"
        );
        assert_eq!(crossed_view.sexpr, view.sexpr);
        assert!(crossed_view.custom.is_none());
    }
    let current = store
        .get_thread_by_root(&activation.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    let cancelled = store
        .control_thread(
            &current.id,
            current.revision,
            ThreadControlAction::Cancel,
            Some("isolated generation guard"),
            Some("test-host"),
        )
        .await
        .unwrap();
    let ThreadMutation::Updated(cancelled) = cancelled else {
        panic!("actual generation fence did not advance")
    };
    assert_eq!(cancelled.generation, activation.generation + 1);
    let mut stale_view = view.clone();
    assert!(
        engine
            .mount_thread_custom(&mut stale_view, manifest)
            .await
            .is_err(),
        "actual old Activation cannot mount after a real generation fence"
    );
    assert_eq!(stale_view.sexpr, view.sexpr);
    assert!(stale_view.custom.is_none());
}

#[test]
fn message_attachment_observation_exposes_public_reference_and_workspace_copy_only() {
    let event = Event::new(
        "message-with-docx".to_string(),
        "User-API".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "text": "Please inspect this document.",
            "attachments": [{
                "id": "attachment_digest",
                "name": "report.docx",
                "media_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "size_bytes": 42,
                "sha256": "digest",
                "content": "private document contents must not be inlined",
                "storage_path": "/runtime-private/message-inputs-v2/events/digest",
                "workspace_path": "/workspace/.morphz/attachments/event/digest/report.docx"
            }]
        })
        .as_object()
        .unwrap()
        .clone(),
    );

    let rendered = event_text(&event);
    assert!(rendered.contains("Please inspect this document."));
    assert!(rendered.contains("report.docx"));
    assert!(rendered.contains("/workspace/.morphz/attachments/event/digest/report.docx"));
    assert!(rendered.contains("morphz://attachment/message-with-docx/attachment_digest"));
    assert!(rendered.contains("No attachment content was pre-extracted"));
    assert!(!rendered.contains("private document contents must not be inlined"));
    assert!(!rendered.contains("storage_path"));
    assert!(!rendered.contains("/runtime-private/message-inputs-v2"));
}
