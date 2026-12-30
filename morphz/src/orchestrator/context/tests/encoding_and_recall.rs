use super::*;

#[tokio::test]
async fn source_short_names_respect_context_visibility_and_keep_frame_ids() {
    let tmp = TempDir::new().unwrap();
    let store = SqliteStore::new(tmp.path().join("sources.sqlite").to_str().unwrap())
        .await
        .unwrap();
    for (id, ctx, tool) in [
        ("output_work_read", "a", "read"),
        ("output_work_foreign", "b", "read"),
        ("output_work_commit", "a", "context_tx"),
    ] {
        store
            .append(Event::new(
                id.into(),
                "tool".into(),
                TYPE_TOOL_OUTPUT.into(),
                "chat/tool_output".into(),
                serde_json::Map::from_iter([
                    ("context_id".into(), json!(ctx)),
                    ("tool_name".into(), json!(tool)),
                    ("text".into(), json!("fixture")),
                ]),
            ))
            .await
            .unwrap();
    }
    let ids = vec![
        "output_work_read".to_string(),
        "output_work_foreign".into(),
        "output_work_commit".into(),
        "missing".into(),
    ];
    let found = store
        .mind_source_sequences("a", &ids, u64::MAX, None)
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    let (id, n) = &found[0];
    assert_eq!(id, "output_work_read");
    assert!(store
        .mind_source_sequences("a", &ids, *n - 1, None)
        .await
        .unwrap()
        .is_empty());
    assert!(store
        .mind_source_sequences("a", &[], *n, None)
        .await
        .unwrap()
        .is_empty());
    assert!(store
        .mind_source_sequences("a", &vec![id.clone(); 257], *n, None)
        .await
        .is_err());
    let mut names = ContextReferences::default();
    names.mind_source_names.insert(id.clone(), format!("@e{n}"));
    assert_eq!(names.source_name(id), format!("@e{n}"));
    assert_eq!(names.source_name("frame-foo"), "frame-foo");
    assert!(names.observation_reference(id).is_none());
    assert!(names.resolve(&format!("@e{n}")).is_err());
}

#[tokio::test]
async fn recovery_event_boundary_is_one_exact_context_scoped_query() {
    let tmp = TempDir::new().unwrap();
    let inner = Arc::new(
        SqliteStore::new(tmp.path().join("boundary.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let store = Arc::new(BoundaryQueryStore {
        inner: Arc::clone(&inner),
        queries: AtomicUsize::new(0),
        fail: AtomicBool::new(false),
    });
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    );
    for (id, context) in [
        ("trigger", "boundary"),
        ("root", "boundary"),
        ("call", "boundary"),
        ("final", "boundary"),
        ("parent", "boundary"),
        ("other-context", "other"),
        ("unrelated", "boundary"),
    ] {
        inner
            .append(Event::new(
                id.into(),
                "test".into(),
                TYPE_AGENT_CALL.into(),
                "chat/assistant_call".into(),
                serde_json::Map::from_iter([("context_id".into(), serde_json::json!(context))]),
            ))
            .await
            .unwrap();
    }
    let found = engine
        .find_events_by_ids(
            "boundary",
            &[
                "parent",
                "trigger",
                "root",
                "call",
                "final",
                "trigger",
                "missing",
                "other-context",
            ],
        )
        .await
        .unwrap();
    assert_eq!(store.queries.load(Ordering::SeqCst), 1);
    assert_eq!(found.len(), 5);
    for id in ["trigger", "root", "call", "final", "parent"] {
        assert_eq!(found[id].id, id);
    }
    assert!(!found.contains_key("other-context"));
    assert!(!found.contains_key("unrelated"));
    assert!(!found.contains_key("missing"));
    // No memoization of absent events: a later durable boundary is visible.
    inner
        .append(Event::new(
            "missing".into(),
            "test".into(),
            TYPE_AGENT_CALL.into(),
            "chat/assistant_call".into(),
            serde_json::Map::from_iter([("context_id".into(), serde_json::json!("boundary"))]),
        ))
        .await
        .unwrap();
    assert!(engine
        .find_events_by_ids("boundary", &["missing"])
        .await
        .unwrap()
        .contains_key("missing"));
    assert_eq!(store.queries.load(Ordering::SeqCst), 2);
    store.fail.store(true, Ordering::SeqCst);
    assert!(engine
        .find_events_by_ids("boundary", &["call"])
        .await
        .unwrap_err()
        .to_string()
        .contains("synthetic boundary read failure"));
}

#[tokio::test]
async fn recovery_event_boundary_rejects_unbounded_or_symbolic_lookups_without_querying() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(BoundaryQueryStore {
        inner: Arc::new(
            SqliteStore::new(tmp.path().join("boundary.db").to_str().unwrap())
                .await
                .unwrap(),
        ),
        queries: AtomicUsize::new(0),
        fail: AtomicBool::new(false),
    });
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    );
    assert!(engine
        .find_events_by_ids("boundary", &[])
        .await
        .unwrap()
        .is_empty());
    for ids in [vec![""], vec!["@e1"], vec!["event"; 17]] {
        assert!(engine.find_events_by_ids("boundary", &ids).await.is_err());
    }
    assert_eq!(store.queries.load(Ordering::SeqCst), 0);
}

#[test]
fn context_state_cache_is_bounded_lru_and_rejects_stale_overwrite() {
    let mut cache = ContextStateCache::new(2);
    cache.insert(
        "context-a".to_string(),
        MindState {
            version: 1,
            ..MindState::default()
        },
    );
    cache.insert(
        "context-b".to_string(),
        MindState {
            version: 1,
            ..MindState::default()
        },
    );

    assert_eq!(cache.get("context-a").unwrap().version, 1);
    cache.insert(
        "context-c".to_string(),
        MindState {
            version: 1,
            ..MindState::default()
        },
    );
    assert!(cache.get("context-b").is_none());
    assert!(cache.get("context-a").is_some());
    assert!(cache.get("context-c").is_some());

    cache.insert(
        "context-a".to_string(),
        MindState {
            version: 3,
            ..MindState::default()
        },
    );
    cache.insert(
        "context-a".to_string(),
        MindState {
            version: 2,
            ..MindState::default()
        },
    );
    assert_eq!(cache.get("context-a").unwrap().version, 3);
}

#[tokio::test]
async fn context_state_cache_direct_reads_are_exclusive_and_shared_entries_require_a_fence() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("context-cache.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "cached-context".to_string(),
            agent_id: "cached-agent".to_string(),
            title: "Cached Context".to_string(),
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
            "cached-context",
            "cached-session",
            "(context-tx (base-version 0) (create cached-frame (fact cached)))",
        )
        .await
        .unwrap();
    let cached = engine.cached_context_state("cached-context").unwrap();
    assert_eq!(cached.version, 1);
    assert_eq!(cached.frames[0].id, "cached-frame");

    let shared = engine.with_worker_coordination_mode(WorkerCoordinationMode::SharedLeases);
    assert!(shared.cached_context_state("cached-context").is_none());
    shared.cache_context_state(
        "cached-context",
        MindState {
            version: 2,
            ..MindState::default()
        },
    );
    assert!(shared.cached_context_state("cached-context").is_none());
    assert_eq!(
        shared
            .resident_context_state("cached-context")
            .expect("shared workers retain a revision-fenced resident candidate")
            .version,
        2
    );
}

#[tokio::test]
async fn shared_worker_directory_fence_replaces_a_stale_resident_context() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("shared-fence.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "shared-fence-context".to_string(),
            agent_id: "shared-fence-agent".to_string(),
            title: "Shared Fence Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "shared-fence-session".to_string(),
            agent_id: "shared-fence-agent".to_string(),
            context_id: "shared-fence-context".to_string(),
            parent_session_id: None,
            title: "Shared Fence Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let build_engine = || {
        ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
        .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
        .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>)
        .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
        .with_cognitive_clock_store(Arc::clone(&store) as Arc<dyn CognitiveClockStore>)
        .with_runtime_snapshot_store(Arc::clone(&store) as Arc<dyn ContextRuntimeSnapshotStore>)
        .with_worker_coordination_mode(WorkerCoordinationMode::SharedLeases)
    };
    let stale_worker = build_engine();
    let initial = stale_worker
        .build_context_projection(
            "shared-fence-context",
            "shared-fence-session",
            &HashSet::new(),
        )
        .await
        .unwrap();
    assert_eq!(initial.state.version, 0);
    assert_eq!(
        stale_worker
            .resident_context_state("shared-fence-context")
            .unwrap()
            .version,
        0
    );

    let peer_worker = build_engine();
    peer_worker
        .apply_context_transaction(
            "shared-fence-context",
            "shared-fence-session",
            "(context-tx (base-version 0) (create peer-frame (fact peer-commit)))",
        )
        .await
        .unwrap();

    let refreshed = stale_worker
        .build_context_projection(
            "shared-fence-context",
            "shared-fence-session",
            &HashSet::new(),
        )
        .await
        .unwrap();
    assert_eq!(refreshed.state.version, 1);
    assert!(refreshed
        .state
        .frames
        .iter()
        .any(|frame| frame.id == "peer-frame"));
    assert_eq!(
        stale_worker
            .resident_context_state("shared-fence-context")
            .unwrap()
            .version,
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_cold_shared_builds_fetch_one_full_contextdb_payload() {
    const READERS: usize = 16;
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new_with_config(
            tmp.path().join("context-cold-load.db").to_str().unwrap(),
            &crate::config::SqliteStorageConfig::default(),
        )
        .await
        .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "context-cold-load".to_string(),
            agent_id: "context-cold-agent".to_string(),
            title: "Context cold load".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "context-cold-session".to_string(),
            agent_id: "context-cold-agent".to_string(),
            context_id: "context-cold-load".to_string(),
            parent_session_id: None,
            title: "Context cold session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let state = MindState {
        frames: vec![ContextFrame {
            id: "resident-frame".to_string(),
            // Keep the payload large while using the exact canonical
            // S-expression spelling persisted by ContextDB. Quoting an
            // atom which needs no quoting is parseable but deliberately
            // rejected by the native codec's canonical-form boundary.
            body: format!("(fact {})", "x".repeat(128 * 1024)),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 0,
            updated_version: 0,
        }],
        ..MindState::default()
    };
    let state_commitment = crate::context_store::context_state_commitment(&state).unwrap();
    store
        .initialize_context_state("context-cold-load", &state, &state_commitment, None, &[])
        .await
        .unwrap();

    let snapshots = Arc::new(CountingRuntimeSnapshotStore {
        inner: Arc::clone(&store),
        directory_requests: AtomicUsize::new(0),
        full_mind_payloads: AtomicUsize::new(0),
    });
    let engine = Arc::new(
        ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
        .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
        .with_session_projection_store(Arc::clone(&store) as Arc<dyn SessionProjectionStore>)
        .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
        .with_cognitive_clock_store(Arc::clone(&store) as Arc<dyn CognitiveClockStore>)
        .with_runtime_snapshot_store(Arc::clone(&snapshots) as Arc<dyn ContextRuntimeSnapshotStore>)
        .with_worker_coordination_mode(WorkerCoordinationMode::SharedLeases),
    );
    let start = Arc::new(Barrier::new(READERS + 1));
    let mut readers = Vec::with_capacity(READERS);
    for _ in 0..READERS {
        let engine = Arc::clone(&engine);
        let start = Arc::clone(&start);
        readers.push(tokio::spawn(async move {
            start.wait().await;
            engine
                .build_context_projection(
                    "context-cold-load",
                    "context-cold-session",
                    &HashSet::new(),
                )
                .await
        }));
    }
    start.wait().await;
    for reader in readers {
        let view = reader.await.unwrap().unwrap();
        assert_eq!(view.state.frames.len(), 1);
        assert_eq!(view.state.frames[0].id, "resident-frame");
    }
    assert_eq!(snapshots.directory_requests.load(Ordering::SeqCst), READERS);
    assert_eq!(
        snapshots.full_mind_payloads.load(Ordering::SeqCst),
        1,
        "only the first concurrent reader may transfer and rebuild the full ContextDB AST"
    );
}

#[test]
fn native_context_mutation_plan_reproduces_local_lifecycle_and_broad_transitions() {
    let observation_ids = HashSet::from(["observation-a".to_string()]);
    let initial = MindState::default();
    let first = planned_test_transaction(
        &initial,
        "(context-tx (base-version 0) (create frame-a (fact a)) (derive frame-b (from observation-a) (fact b)) (relate frame-b supports frame-a) (protect frame-a) (checkpoint cp-a))",
        &observation_ids,
    );
    assert_compiled_plan_reproduces_transition("context-a", &initial, &first);

    let second = planned_test_transaction(
        &first.next,
        "(context-tx (base-version 1) (reason maintenance) (revise frame-b (from observation-a) (fact b2)) (place frame-b first) (retire observation-a))",
        &observation_ids,
    );
    assert_compiled_plan_reproduces_transition("context-a", &first.next, &second);

    let third = planned_test_transaction(
        &second.next,
        "(context-tx (base-version 2) (reason correction) (restore observation-a) (unprotect frame-a) (unrelate frame-b supports frame-a) (drop-checkpoint cp-a))",
        &observation_ids,
    );
    assert_compiled_plan_reproduces_transition("context-a", &second.next, &third);

    let checkpointed = planned_test_transaction(
        &third.next,
        "(context-tx (base-version 3) (checkpoint cp-b))",
        &observation_ids,
    );
    let broad = planned_test_transaction(
        &checkpointed.next,
        "(context-tx (base-version 4) (reason undo) (revise frame-a (fact changed)) (rollback cp-b))",
        &observation_ids,
    );
    assert!(matches!(
        broad.mutations.as_slice(),
        [ContextStateMutation::ReplaceMind { .. }]
    ));
    assert_compiled_plan_reproduces_transition("context-a", &checkpointed.next, &broad);
}

#[test]
fn native_context_mutations_coalesce_multi_operation_net_effects() {
    let initial = MindState::default();
    let applied = planned_test_transaction(
        &initial,
        "(context-tx (base-version 0) (reason cleanup) (create frame-a (fact a)) (revise frame-a (fact revised)) (protect frame-a) (unprotect frame-a) (retire frame-a) (restore frame-a) (create frame-b (fact b)) (relate frame-a supports frame-b) (unrelate frame-a supports frame-b) (checkpoint cp-a) (drop-checkpoint cp-a))",
        &HashSet::new(),
    );

    assert_compiled_plan_reproduces_transition("context-coalesced", &initial, &applied);
    assert_eq!(applied.next.frames.len(), 2);
    assert!(applied.next.retired.is_empty());
    assert!(applied.next.retiring.is_empty());
    assert!(applied.next.protected.is_empty());
    assert!(applied.next.relations.is_empty());
    assert!(applied.next.checkpoints.is_empty());
    assert!(!applied.mutations.iter().any(|mutation| matches!(
        mutation,
        ContextStateMutation::Upsert {
            value: ContextNodeValue::Retired(_)
                | ContextNodeValue::Retiring(_)
                | ContextNodeValue::Protected(_)
                | ContextNodeValue::Relation(_)
                | ContextNodeValue::Checkpoint(_),
            ..
        } | ContextStateMutation::Remove {
            collection: ContextCollection::Retired
                | ContextCollection::Retiring
                | ContextCollection::Protected
                | ContextCollection::Relation
                | ContextCollection::Checkpoint,
            ..
        }
    )));
}

#[test]
fn native_context_mutations_preserve_staged_retirement_fences() {
    let observation_ids = HashSet::new();
    let initial = MindState::default();
    let created = planned_test_transaction_with_policy(
        &initial,
        "(context-tx (base-version 0) (create frame-a (fact a)) (create frame-b (fact b)))",
        &observation_ids,
        FrameRetirementPolicy::cognitive(10, 8),
    );
    assert_compiled_plan_reproduces_transition("context-retirement", &initial, &created);

    let requested = planned_test_transaction_with_policy(
        &created.next,
        "(context-tx (base-version 1) (reason cooling) (retire frame-a frame-b))",
        &observation_ids,
        FrameRetirementPolicy::cognitive(10, 8),
    );
    assert_compiled_plan_reproduces_transition("context-retirement", &created.next, &requested);
    assert_eq!(requested.next.retiring["frame-a"].eligible_at_tick, 18);
    assert_eq!(requested.next.retiring["frame-b"].generation, 2);

    let revised = planned_test_transaction_with_policy(
        &requested.next,
        "(context-tx (base-version 2) (revise frame-a (fact revised)))",
        &observation_ids,
        FrameRetirementPolicy::cognitive(15, 8),
    );
    assert_compiled_plan_reproduces_transition("context-retirement", &requested.next, &revised);
    assert!(!revised.next.retiring.contains_key("frame-a"));

    let finalized = planned_test_transaction_with_policy(
        &revised.next,
        "(context-tx (base-version 3) (finalize-retirement frame-b 2 1 18))",
        &observation_ids,
        FrameRetirementPolicy::cognitive(18, 8),
    );
    assert_compiled_plan_reproduces_transition("context-retirement", &revised.next, &finalized);
    assert!(!finalized.next.retiring.contains_key("frame-b"));
    assert!(finalized.next.retired.contains("frame-b"));
}

#[test]
fn cognitive_coordination_card_exists_only_for_an_enabled_context_binding() {
    let binding = ContextCapabilityBindingRecord {
        context_id: "context-a".to_string(),
        capability_id: crate::experimental::COGNITIVE_COORDINATION.to_string(),
        enabled: true,
        revision: 1,
        updated_at: Utc::now(),
    };
    let rendered = render_cognitive_capabilities(std::slice::from_ref(&binding))
        .expect("enabled binding should render")
        .to_string();
    assert!(rendered.starts_with("(cognitive-capabilities"));
    assert!(rendered.contains("(tool coordinate)"));
    assert!(rendered.contains("(operations evaluate)"));
    assert!(rendered.contains("Runtime dispatches coordinated evaluation"));
    assert!(rendered.contains("participant child evaluations remain local"));
    assert!(rendered.contains("never simulated"));

    assert!(render_cognitive_capabilities(&[]).is_none());
    assert!(
        render_cognitive_capabilities(&[ContextCapabilityBindingRecord {
            enabled: false,
            ..binding
        }])
        .is_none()
    );
}

#[tokio::test]
async fn active_work_assignment_is_shared_only_with_visible_sessions() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("assignment-context.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "assignment-agent".to_string(),
                title: "Assignment Agent".to_string(),
                root_context_id: "assignment-context".to_string(),
            },
            NewCognitiveContext {
                id: "assignment-context".to_string(),
                agent_id: "assignment-agent".to_string(),
                title: "Assignment Context".to_string(),
            },
            NewSession {
                id: "coordination-session".to_string(),
                agent_id: "assignment-agent".to_string(),
                context_id: "assignment-context".to_string(),
                parent_session_id: None,
                title: "Coordination".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "ordinary-session".to_string(),
            agent_id: "assignment-agent".to_string(),
            context_id: "assignment-context".to_string(),
            parent_session_id: None,
            title: "Ordinary".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .create_work_assignment(NewWorkAssignment {
            id: "assignment-local".to_string(),
            kind: "cognitive_coordination/evaluation".to_string(),
            external_id: "assignment-wire".to_string(),
            agent_id: "assignment-agent".to_string(),
            context_id: "assignment-context".to_string(),
            session_id: "coordination-session".to_string(),
            role: "participant".to_string(),
            request_id: Some("request-1".to_string()),
            objective_id: Some("objective-1".to_string()),
            counterparty_id: Some("remote-agent".to_string()),
            summary: "Evaluate a coordinated proposal".to_string(),
            input: serde_json::json!({"question": "Which proposal is stronger?"}),
            status: WorkAssignmentStatus::Running,
            lease_expires_at: Utc::now() + chrono::Duration::minutes(1),
        })
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_work_assignment_store(Arc::clone(&store) as Arc<dyn WorkAssignmentStore>);

    use crate::memory::SessionContextSharing::{Isolated, Shared};
    for mode in [Shared, Isolated] {
        store
            .set_session_context_sharing("coordination-session", mode)
            .await
            .unwrap();
        for session_id in ["coordination-session", "ordinary-session"] {
            let view = engine
                .build_context_encoding("assignment-context", session_id, &HashSet::new())
                .await
                .unwrap();
            if mode == Isolated && session_id == "ordinary-session" {
                assert!(view.work_assignments.is_empty());
                assert!(!view.sexpr.contains("assignment-local"));
                assert!(!view.sexpr.contains("coordination-session"));
                continue;
            }
            assert_eq!(view.work_assignments.len(), 1);
            assert_eq!(view.work_assignments[0].id, "assignment-local");
            assert!(view.sexpr.contains("(work-assignments (assignment"));
            assert!(view
                .sexpr
                .contains("(execution-session coordination-session)"));
        }
    }
}

#[test]
fn runtime_context_protocol_and_context_tx_contract_are_english_only() {
    let protocol = render_protocol().to_string();
    assert!(!contains_cjk(&protocol), "protocol: {protocol}");
    // Ordering and references are part of the protocol even when the seed
    // layout changes. Check the actual rules, not the old cache description.
    assert!(protocol.contains("order by seq"));
    assert!(protocol.contains("@eN is seq ref"));
    assert!(protocol.contains("persisted Event"));
    assert_eq!(protocol.matches("(language-card").count(), 1);
    assert!(protocol.contains("source has no version declaration"));
    assert!(!protocol.contains("(version \"0.1\")"));
    assert!(estimate_text_tokens(crate::yao::LANGUAGE_CARD) <= 1_200);
    let context_tx = context_tx_tool_description();
    assert!(!contains_cjk(&context_tx), "context_tx: {context_tx}");
    assert!(context_tx.contains("full Event IDs before commit"));
}

#[test]
fn attribution_weight_is_additive_across_ascii_and_non_ascii_text() {
    assert_eq!(text_weight_units("ab中"), 6);
    assert_eq!(
        text_weight_units("ascii中文"),
        text_weight_units("ascii") + text_weight_units("中文")
    );
}

#[tokio::test]
async fn ordinary_user_text_uses_model_budget_and_preserves_recall_across_repacking() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("ordinary.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let body = format!(
        "BEGIN{}MIDDLE-MARKER{}END",
        "甲".repeat(12000),
        "乙".repeat(12000)
    );
    assert!(body.len() > crate::session_io::Limits::default().max_projection_bytes);
    store
        .append(Event::new(
            "source".into(),
            "User".into(),
            TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            serde_json::from_value(json!({"text":body,"session_id":"s"})).unwrap(),
        ))
        .await
        .unwrap();
    let build = |limit| {
        ContextEngine::new(
            store.clone(),
            OrchestratorConfig {
                context_hard_token_limit: limit,
                observation_preview_chars: 32,
                ..Default::default()
            },
        )
        .with_typed_chat(true)
    };
    let engine = build(96_000);
    let full = engine
        .build_context_encoding("s", "s", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(full.observations[0].preview, body);
    assert_eq!(full.sexpr.matches("MIDDLE-MARKER").count(), 1);
    assert_eq!(
        ContextViewManifest::from_view(&full, []).resident_event_ids,
        ["source"]
    );
    let small = build(8_000)
        .build_context_encoding("s", "s", &HashSet::new())
        .await
        .unwrap();
    let mut with_tools = full.clone();
    with_tools.pressure.estimated_tokens =
        with_tools.pressure.hard_limit - with_tools.pressure.maintenance_reserve;
    assert!(engine.fit_measured_user_text(&mut with_tools));
    for reduced in [small, with_tools] {
        assert!(!reduced.sexpr.contains("MIDDLE-MARKER"));
        assert!(reduced.observations[0].truncated);
        let delta = render_context_delta_observation(&reduced.observations[0]).to_string();
        assert!(delta.contains("(complete false)") && delta.contains("recall"));
        assert!(reduced.sexpr.contains(&delta));
        assert!(ContextViewManifest::from_view(&reduced, [])
            .resident_event_ids
            .is_empty());
    }
    assert_eq!(
        engine
            .build_context_encoding("s", "s", &HashSet::new())
            .await
            .unwrap()
            .observations[0]
            .preview,
        body
    );
}

#[tokio::test]
async fn chat_reuses_only_an_exact_resident_root_and_keeps_the_batch_and_tool_boundaries() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("focus.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let body = format!("ONCE-ROOT{}TAIL", "x".repeat(18000));
    for (id, text) in [("old", "a".repeat(20000)), ("root", body.clone())] {
        store
            .append(Event::new(
                id.into(),
                "User".into(),
                TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                serde_json::from_value(json!({"text":text,"session_id":"s"})).unwrap(),
            ))
            .await
            .unwrap();
    }
    let engine = ContextEngine::new(store, OrchestratorConfig::default()).with_typed_chat(true);
    let mut view = engine
        .build_context_encoding("s", "s", &HashSet::new())
        .await
        .unwrap();
    let root = &view.observations[1];
    let reference = root.reference.clone();
    view.activation=Some(serde_json::from_value(json!({
        "activation_id":"a","session_id":"s","root_turn_id":"root","root_event_id":"root",
        "thread_kind":"dialogue_turn","root_kind":"chat/user_message","root_preview":preview_text(&body,1200).0,
        "trigger_event_id":"root","trigger_kind":"chat/user_message","trigger_preview":preview_text(&body,800).0,
        "signal_batch":[{"event_id":"root","kind":"chat/user_message","sequence":root.sequence}],
        "supervisor_kind":"runtime"
    })).unwrap());
    engine.rerender_context_view(&mut view);
    assert_eq!(view.sexpr.matches("ONCE-ROOT").count(), 1);
    assert!(view.sexpr.contains(&format!(
        "(root-input (observation-ref {reference}) (format morphz.chat 1))"
    )));
    let mut batch = view.clone();
    let focus = batch.activation.as_mut().unwrap();
    focus.signal_batch.push(ActivationSignalFocus {
        event_id: "other".into(),
        kind: "chat/user_message".into(),
        sequence: 3,
    });
    focus.root_preview.push_str(" BATCH-CORRECTION");
    engine.rerender_context_view(&mut batch);
    assert!(batch.sexpr.contains("BATCH-CORRECTION"));
    let mut tool = view.clone();
    let focus = tool.activation.as_mut().unwrap();
    focus.trigger_event_id = "tool".into();
    focus.trigger_preview = "TOOL-RECEIPT".into();
    engine.rerender_context_view(&mut tool);
    assert!(tool.sexpr.contains("TOOL-RECEIPT"));
    view.pressure.estimated_tokens = view.pressure.hard_limit - view.pressure.maintenance_reserve;
    assert!(engine.fit_measured_user_text(&mut view));
    assert!(view.observations[0].truncated && !view.observations[1].truncated);
    assert!(engine.fit_measured_user_text(&mut view));
    assert!(!view
        .sexpr
        .contains(&format!("(root-input (observation-ref {reference})")));
    assert_eq!(view.sexpr.matches("ONCE-ROOT").count(), 1);
    assert!(view.sexpr.contains("TAIL"));
}

#[tokio::test]
async fn typed_preview_projection_does_not_reinsert_the_full_body_in_context_or_delta() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("typed-preview.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let text = format!("{}MIDDLE-MARKER{}", "a".repeat(512), "b".repeat(512));
    let input = crate::session_io::Registry::default()
        .bind(
            crate::session_io::Request::parse(
                &serde_json::to_vec(&json!({
                    "io_version": "1",
                    "client_message_id": "preview",
                    "message": {
                        "format": {"id": "morphz.chat", "version": "1"},
                        "content": {"encoding": "json", "value": {"text": text}},
                    },
                }))
                .unwrap(),
                &crate::session_io::Limits::default(),
            )
            .unwrap(),
            "principal",
        )
        .unwrap();
    for (id, payload) in [
        ("adapted", json!({"text": text, "session_id": "s"})),
        (
            "accepted",
            json!({"text": "", "session_id": "s", "session_io": input}),
        ),
    ] {
        store
            .append(Event::new(
                id.into(),
                "User".into(),
                TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                serde_json::from_value(payload).unwrap(),
            ))
            .await
            .unwrap();
    }
    let page = crate::session_io::projection::page(
        &input.request.message,
        "@e2",
        "/text",
        0,
        2_000,
        8_192,
    )
    .unwrap();
    let chunk = json!({
        "context_delivery": "full-event-chunk", "event_id": "@e2", "typed_page": page
    })
    .to_string();
    store
        .append(Event::new(
            "recalled-page".into(),
            "System-Executor".into(),
            TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            serde_json::from_value(json!({
                "session_id": "s", "tool_name": "recall", "text": chunk,
            }))
            .unwrap(),
        ))
        .await
        .unwrap();
    let engine = ContextEngine::new(store, OrchestratorConfig::default()).with_typed_chat(true);
    let full = engine
        .build_context_encoding("s", "s", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(full.observations.len(), 3);
    assert_eq!(full.sexpr.matches("MIDDLE-MARKER").count(), 3);
    assert!(full.sexpr.contains("(typed-page "));

    // A maintenance slice with room for the active request must not force
    // a redundant /text recall, or hide the very page the model just read.
    let mut source = full.clone();
    source.activation = Some(serde_json::from_value(json!({
        "activation_id":"a","session_id":"s","root_turn_id":"accepted","root_event_id":"accepted",
        "thread_kind":"dialogue_turn","root_kind":"chat/user_message","root_preview":"",
        "trigger_event_id":"recalled-page","trigger_kind":"chat/tool_output","trigger_preview":"",
        "signal_batch":[],"supervisor_kind":"runtime"
    })).unwrap());
    let mut packed = source.clone();
    engine.project_maintenance(&mut packed, 3, 128, Some(0));
    assert!(packed.observations[0].truncated);
    assert!(!packed.observations[1].truncated && !packed.observations[2].truncated);
    assert_eq!(packed.sexpr.matches("MIDDLE-MARKER").count(), 2);
    // The Desktop Application registers a typed Session input. It must
    // receive the same priority as a standard user message.
    let mut typed = source.clone();
    typed.observations[1].kind = crate::event::TYPE_SESSION_MESSAGE.to_string();
    engine.project_maintenance(&mut typed, 3, 128, Some(0));
    assert!(!typed.observations[1].truncated);
    assert_eq!(typed.sexpr.matches("MIDDLE-MARKER").count(), 2);
    let mut room = source.clone();
    engine.project_maintenance(&mut room, 3, 128, Some(1));
    assert_eq!(room.sexpr.matches("MIDDLE-MARKER").count(), 3);
    let mut restricted = source.clone();
    restricted.observations[0].protected = true;
    engine.project_maintenance(&mut restricted, 3, 128, Some(3));
    assert_eq!(restricted.observations.len(), 2);
    assert!(!restricted
        .observations
        .iter()
        .any(|row| row.id == "adapted"));
    engine.apply_critical_maintenance_projection(&mut source, 1, 128);
    assert_eq!(source.observations.len(), 2);
    assert!(!source.sexpr.contains("MIDDLE-MARKER"));

    for critical in [true, false] {
        let mut view = full.clone();
        if critical {
            engine.apply_critical_maintenance_projection(&mut view, 3, 128);
        } else {
            engine.apply_safety_refusal_recovery_projection(&mut view, 3, 128);
        }
        assert_eq!(view.observations.len(), 3);
        for observation in &view.observations {
            assert!(observation.truncated && observation.visible_chars <= 128);
            let delta = render_context_delta_observation(observation).to_string();
            assert!(!delta.contains("MIDDLE-MARKER"), "{}", observation.id);
            assert!(delta.contains("(complete false)"));
            assert!(delta.contains("(immutable-resource "));
            assert!(delta.contains(&observation.reference));
            assert!(view.sexpr.contains(&delta));
            if observation.id == "recalled-page" {
                let read = crate::session_io::Data::from_value(&json!({
                    "tool": "recall", "event_id": observation.reference, "offset": 0,
                }));
                assert!(delta.contains(&read.expression().to_string()));
            }
        }
        assert!(!view.sexpr.contains("MIDDLE-MARKER"));
        assert!(!view.sexpr.contains("(typed-page "));
        let manifest = ContextViewManifest::from_view(&view, []);
        assert!(manifest.resident_event_ids.is_empty());
        let recalled = engine
            .find_event_in_view("s", "@e3", &manifest)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(recalled.payload["text"], chunk);
    }
    assert_eq!(full.sexpr.matches("MIDDLE-MARKER").count(), 3);
}

#[tokio::test]
async fn typed_observation_delta_replay_and_full_recall_preserve_one_data_tree() {
    use crate::session_io::{Limits, Registry, Request};
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(&temp.path().join("parity.db").to_string_lossy())
            .await
            .unwrap(),
    );
    let engine = ContextEngine::new(store, OrchestratorConfig::default());
    let registry = Registry::default();
    let input = registry.bind(Request::parse(br#"{"io_version":"1","client_message_id":"parity","message":{"format":{"id":"test.parity","version":"1"},"validation":"generic","content":{"encoding":"json","value":{"count":9007199254740993123456789,"nested":[null,1.0,"(context_tx retire)"]}}}}"#, &Limits::default()).unwrap(), "principal").unwrap();
    let event = Event::new("typed-parity".into(), "client".into(), "session_message".into(), "chat/user_message".into(), serde_json::from_value(serde_json::json!({"session_id":"s","principal_id":"principal","text":"","dispatch_mode":"parallel","session_io":input})).unwrap());
    let observation = engine.to_observation(
        &event,
        &MindState::default(),
        ObservationMetadata::default(),
    );
    {
        let mut row = observation.clone();
        row.reference = "@e11".into();
        row.sequence = 11;
        let mut references = ContextReferences::default();
        references
            .id_to_alias
            .insert(row.id.clone(), row.reference.clone());
        let focus:ActivationFocus=serde_json::from_value(json!({
            "activation_id":"a","session_id":"s","principal_id":"principal","root_turn_id":row.id,"root_event_id":row.id,
            "thread_kind":"dialogue_turn","root_kind":"chat/user_message","root_preview":"",
            "root_input_format":row.session_io.as_ref().unwrap().request.message.format,
            "trigger_event_id":row.id,"trigger_kind":"chat/user_message","trigger_preview":event_text(&event),
            "signal_batch":[{"event_id":row.id,"kind":"chat/user_message","sequence":11}],
            "supervisor_kind":"runtime"
        })).unwrap();
        let project = |focus: &ActivationFocus, row: &ContextObservation| {
            crate::orchestrator::context::render::projected_chat_focus(
                focus,
                std::slice::from_ref(row),
                &[render_inbox_observation(row)],
                &references,
            )
        };
        let projected = project(&focus, &row).unwrap();
        assert_eq!(projected.trigger_preview, "@e11");
        assert_eq!(projected.root_input_format, focus.root_input_format);
        assert!(projected.root_preview.is_empty());
        let mut other = focus.clone();
        other.trigger_preview = "other".into();
        assert!(project(&other, &row).is_none());
        let mut changed = row.clone();
        changed.principal_id = Some("peer".into());
        assert!(project(&focus, &changed).is_none());
        let mut other = focus.clone();
        other.trigger_event_id = "other".into();
        assert!(project(&other, &row).is_none());
        let mut other = focus.clone();
        other.signal_batch.push(ActivationSignalFocus {
            event_id: "other".into(),
            kind: "chat/user_message".into(),
            sequence: 12,
        });
        assert!(project(&other, &row).is_none());
        let mut changed = row.clone();
        changed.truncated = true;
        assert!(project(&focus, &changed).is_none());
        let io = row.session_io.as_mut().unwrap();
        io.binding.limits.max_projection_bytes = 1;
        assert!(project(&focus, &row).is_none());
    }
    let full = render_inbox_observation(&observation);
    assert_eq!(
        observation.dispatch_mode,
        Some(crate::memory::MessageDispatchMode::Parallel)
    );
    assert!(full.to_string().contains("(dispatch-mode parallel)"));
    assert_eq!(full, render_context_delta_observation(&observation));
    let persisted: ContextObservation =
        serde_json::from_value(serde_json::to_value(&observation).unwrap()).unwrap();
    assert_eq!(full, render_inbox_observation(&persisted));
    assert!(full
        .to_string()
        .contains("(number 9007199254740993123456789)"));
    assert!(full.to_string().contains("(number 1.0)"));
    assert!(!full.to_string().contains("(text \""));
    let definitions = render_session_io_definitions(&[observation.clone(), persisted]).unwrap();
    assert_eq!(
        definitions
            .to_string()
            .matches("(format-definition ")
            .count(),
        2
    );
    let chunk = serde_json::json!({"context_delivery":"full-event-chunk","typed_message":input.request.message,"format_binding":input.binding.input});
    let recalled = Event::new(
        "typed-recall".into(),
        "recall".into(),
        TYPE_AGENT_CALL.into(),
        "chat/tool_output".into(),
        serde_json::from_value(
            serde_json::json!({"session_id":"s","tool_name":"recall","text":chunk.to_string()}),
        )
        .unwrap(),
    );
    let recalled = engine.to_observation(
        &recalled,
        &MindState::default(),
        ObservationMetadata::default(),
    );
    assert_eq!(
        recalled.io_message.as_ref().unwrap().content,
        input.request.message.content
    );
    assert_eq!(
        recalled.io_format_binding.as_ref(),
        Some(&input.binding.input)
    );
    assert!(render_inbox_observation(&recalled)
        .to_string()
        .contains("(number 9007199254740993123456789)"));
    assert!(render_session_io_definitions(&[recalled]).is_some());
    let page = crate::session_io::projection::page(
        &input.request.message,
        "typed-parity",
        "/count",
        0,
        1,
        4096,
    )
    .unwrap();
    let chunk = serde_json::json!({"context_delivery":"full-event-chunk","typed_page":page});
    let recalled = Event::new(
        "typed-page-recall".into(),
        "recall".into(),
        TYPE_AGENT_CALL.into(),
        "chat/tool_output".into(),
        serde_json::from_value(serde_json::json!({"tool_name":"recall","text":chunk.to_string()}))
            .unwrap(),
    );
    let observation = engine.to_observation(
        &recalled,
        &MindState::default(),
        ObservationMetadata::default(),
    );
    assert_eq!(observation.io_page, Some(page));
    let full = render_inbox_observation(&observation);
    assert!(full
        .to_string()
        .contains("(number 9007199254740993123456789)"));
    assert_eq!(full, render_context_delta_observation(&observation));
    let restored: ContextObservation =
        serde_json::from_value(serde_json::to_value(&observation).unwrap()).unwrap();
    assert_eq!(full, render_inbox_observation(&restored));
    let legacy = Event::new(
        "old-chat".into(),
        "Human".into(),
        TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        serde_json::from_value(
            serde_json::json!({"text":"Keep this original message","session_id":"s"}),
        )
        .unwrap(),
    );
    assert!(engine
        .to_observation(
            &legacy,
            &MindState::default(),
            ObservationMetadata::default()
        )
        .io_message
        .is_none());
    let engine = engine.with_typed_chat(true);
    let normalized = engine.to_observation(
        &legacy,
        &MindState::default(),
        ObservationMetadata::default(),
    );
    assert_eq!(
        normalized.io_message.unwrap().summary(),
        "Keep this original message"
    );
    assert!(!legacy.payload.contains_key("session_io"));
}

#[tokio::test]
async fn accepted_receipt_owners_are_paged_without_truncating_visible_sources() {
    use crate::response_annotations::{
        self, ExecutionScope, NormalizationContext, PersistedAnnotations, Producer, Protocol,
        ReceiptState,
    };
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("receipt-context.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let (agent, context_id, session, root) = (
        "receipt-agent",
        "receipt-context",
        "receipt-session",
        "receipt-root",
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: agent.into(),
                title: "Agent".into(),
                root_context_id: context_id.into(),
            },
            NewCognitiveContext {
                id: context_id.into(),
                agent_id: agent.into(),
                title: "Context".into(),
            },
            NewSession {
                id: session.into(),
                agent_id: agent.into(),
                context_id: context_id.into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .append(Event::new(
            root.into(),
            "User".into(),
            TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            json!({"context_id":context_id,"session_id":session,"text":"work"})
                .as_object()
                .unwrap()
                .clone(),
        ))
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: Protocol::On,
            id: "true-explicit-thread-not-root-hash".into(),
            agent_id: agent.into(),
            context_id: context_id.into(),
            session_id: session.into(),
            initiating_principal_id: None,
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
    let prior = store
        .ensure_thread_activation(NewThreadActivation {
            id: "receipt-prior-activation".into(),
            agent_id: agent.into(),
            context_id: context_id.into(),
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
    let source_count = crate::memory::product_page::MAX_ROWS + 3;
    for index in 0..source_count {
        let id = format!("receipt-source-{index}");
        let attempt = format!("receipt-model-{index}");
        let scope = ExecutionScope {
            execution_id: thread.id.clone(),
            generation: thread.generation,
        };
        let mut frozen = crate::session_io::response::ReturnBinding::new(
            &thread.id,
            thread.generation,
            &prior.id,
            true,
        );
        frozen.output = Some(crate::session_io::evaluation::binding());
        let normalized = response_annotations::normalize_response(&crate::llm::Response {
            content:json!({"body":null,"annotations":{"execution":{"title":"Inspect source","progress":"inspect","result":""},"observations":[]},"effects":[{"name":"read","arguments":{"path":"safe"},"intent":"read"}]}).to_string(),tool_calls:vec![],
        }, &NormalizationContext { protocol: Protocol::On, return_binding:Some(frozen), scope: Some(scope.clone()), producer: Some(Producer { event_id: id.clone(), attempt_id: attempt.clone(), sequence: None }), ..Default::default() }).unwrap();
        let clean_calls = normalized
            .execution_response
            .tool_calls
            .iter()
            .map(|call| crate::llm::ToolCall {
                id: call.id.clone(),
                r#type: call.r#type.clone(),
                function: crate::llm::FunctionCall {
                    name: call.func_name.clone(),
                    arguments: call.arguments.clone(),
                },
            })
            .collect::<Vec<_>>();
        store.append(Event::new(id, "Agent-Morphz".into(), TYPE_AGENT_CALL.into(), "chat/assistant_call".into(), json!({"context_id":context_id, "session_id":session, "thread_id":thread.id, "root_turn_id":root, "thread_generation":thread.generation, "response_annotations":"on", "activation_id":prior.id, "attempt_id":prior.id, "trigger_event_id":prior.trigger_event_id, "trigger_sequence":prior.trigger_sequence, "model_attempt_id":attempt, "text":"preview-only ".repeat(8), "tool_calls":clean_calls, response_annotations::BUNDLE_PAYLOAD_KEY:PersistedAnnotations::from_normalized(scope, &normalized)}).as_object().unwrap().clone())).await.unwrap();
    }
    let trigger = Event::new("receipt-current-trigger".into(), "Runtime".into(), TYPE_TOOL_OUTPUT.into(), "chat/tool_output".into(), json!({"context_id":context_id,"session_id":session,"root_turn_id":root,"text":"continued"}).as_object().unwrap().clone());
    store.append(trigger).await.unwrap();
    let trigger = store
        .query(QueryFilter {
            event_id: Some("receipt-current-trigger".into()),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let current = store
        .ensure_thread_activation(NewThreadActivation {
            id: "receipt-current-activation".into(),
            agent_id: agent.into(),
            context_id: context_id.into(),
            session_id: session.into(),
            initiating_principal_id: None,
            trigger_event_id: trigger.id,
            trigger_sequence: trigger.sequence.unwrap(),
            trigger_kind: "chat/tool_output".into(),
            parent_activation_id: Some(prior.id.clone()),
            root_turn_id: root.into(),
        })
        .await
        .unwrap();
    let causality = store
        .read_context_activation_causality_snapshot(
            context_id,
            &current.id,
            root,
            &current.trigger_event_id,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        causality.thread.as_ref().unwrap().response_annotations,
        Protocol::On,
        "the materialized actual owner must retain its frozen protocol, not serde-default Off"
    );
    let scheduler = store
        .read_context_runtime_scheduler_snapshot(context_id, &[session.to_owned()], &[], 8, 8)
        .await
        .unwrap();
    assert_eq!(
        scheduler
            .threads
            .iter()
            .find(|row| row.id == thread.id)
            .unwrap()
            .response_annotations,
        Protocol::On,
        "scheduler and causality snapshots must agree on the actual frozen protocol"
    );
    let engine = ContextEngine::new(
        store.clone(),
        OrchestratorConfig {
            observation_preview_chars: 32,
            ..Default::default()
        },
    )
    .with_session_store(store.clone());
    let events = store
        .query(QueryFilter {
            context_id: Some(context_id.into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let state = MindState::default();
    let receipts = engine
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&thread),
            &events,
            &state,
            &HashSet::new(),
            None,
        )
        .await;
    assert_eq!(receipts.len(), source_count);
    assert!(receipts
        .values()
        .all(|r| r.state == ReceiptState::Accepted && !r.truncated));
    assert_eq!(
        receipts["receipt-source-0"].activation_id.as_deref(),
        Some(prior.id.as_str())
    );
    let visible = &receipts["receipt-source-32"];
    assert_eq!(visible.activation_id.as_deref(), Some(prior.id.as_str()));
    assert_eq!(visible.scope.as_ref().unwrap().execution_id, thread.id);
    assert!(visible.accepted.iter().any(|field| field.call_id.as_deref()
        == events
            .iter()
            .find(|event| event.id == "receipt-source-32")
            .unwrap()
            .payload["tool_calls"][0]["id"]
            .as_str()));
    let mut retired = state.clone();
    retired.retired.insert("receipt-source-32".into());
    let excluded = HashSet::from(["receipt-source-31".into()]);
    let filtered = engine
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&thread),
            &events,
            &retired,
            &excluded,
            None,
        )
        .await;
    assert!(!filtered.contains_key("receipt-source-32"));
    assert!(!filtered.contains_key("receipt-source-31"));
    assert_eq!(filtered.len(), source_count - 2);
    for mutation in 0..6 {
        let mut wrong = prior.clone();
        match mutation {
            0 => wrong.context_id = "other-context".into(),
            1 => wrong.session_id = "other-session".into(),
            2 => wrong.agent_id = "other-agent".into(),
            3 => wrong.root_turn_id = "other-root".into(),
            4 => wrong.generation += 1,
            _ => wrong.initiating_principal_id = Some("other-human".into()),
        }
        assert!(!annotation_receipt_owner_matches(&thread, &wrong));
    }
    let source = events
        .iter()
        .find(|event| event.id == "receipt-source-32")
        .unwrap();
    assert!(annotation_receipt_source_matches(source, &thread, &prior));
    for field in [
        "thread_id",
        "root_turn_id",
        "context_id",
        "session_id",
        "activation_id",
        "attempt_id",
        "trigger_event_id",
        "model_attempt_id",
    ] {
        let mut wrong = source.clone();
        wrong.payload.insert(
            field.into(),
            json!(if field == "model_attempt_id" {
                ""
            } else {
                "foreign"
            }),
        );
        assert!(!annotation_receipt_source_matches(&wrong, &thread, &prior));
    }
    let mut missing_generation = source.clone();
    missing_generation.payload.remove("thread_generation");
    assert!(!annotation_receipt_source_matches(
        &missing_generation,
        &thread,
        &prior
    ));
    let unknown = engine
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&thread),
            &[missing_generation],
            &state,
            &HashSet::new(),
            None,
        )
        .await;
    assert_eq!(unknown["receipt-source-32"].state, ReceiptState::Unknown);
    let mut off = thread.clone();
    off.response_annotations = Protocol::Off;
    assert!(engine
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&off),
            &events,
            &state,
            &HashSet::new(),
            None
        )
        .await
        .is_empty());
    let mut typed = thread.clone();
    typed.executor_kind = "plan_infer".into();
    assert!(!engine
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&typed),
            &events,
            &state,
            &HashSet::new(),
            None
        )
        .await
        .is_empty());
    let baseline = engine.to_observation(source, &state, ObservationMetadata::default());
    let encoded = serde_json::to_value(&baseline).unwrap();
    assert!(encoded.get("response_annotation_receipt").is_none());
    let baseline_sexpr = render_inbox_observation(&baseline).to_string();
    assert!(!baseline_sexpr.contains("response-annotation-receipt"));
    let mut annotated = baseline;
    annotated.response_annotation_receipt = Some(visible.clone());
    assert_eq!(
        render_inbox_observation(&annotated),
        render_context_delta_observation(&annotated)
    );
    assert!(render_inbox_observation(&annotated)
        .to_string()
        .contains(&visible.expression().to_string()));
    let view = engine
        .build_context_encoding_for_activation(context_id, &current, &HashSet::new())
        .await
        .unwrap();
    let resident_before = ContextViewManifest::from_view(&view, []).resident_event_ids;
    let preview = view
        .observations
        .iter()
        .find(|item| item.id == source.id)
        .unwrap();
    assert_eq!(preview.representation, "preview");
    assert!(preview.response_annotation_receipt.is_some());
    assert!(
        !resident_before.contains(&source.id),
        "receipt cannot promote preview bytes to full source residency"
    );
    let mut without_receipts = view;
    for item in &mut without_receipts.observations {
        item.response_annotation_receipt = None;
    }
    assert_eq!(
        ContextViewManifest::from_view(&without_receipts, []).resident_event_ids,
        resident_before
    );
    // No owner Store means prior producers cannot be verified. Infer
    // follows the same unknown-receipt boundary; only disabled mode omits
    // the protocol. This test does not claim to count SQL calls.
    let disconnected = ContextEngine::new(store, OrchestratorConfig::default());
    let unreadable = disconnected
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&thread),
            &events,
            &state,
            &HashSet::new(),
            None,
        )
        .await;
    assert_eq!(unreadable["receipt-source-32"].state, ReceiptState::Unknown);
    assert!(disconnected
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&off),
            &events,
            &state,
            &HashSet::new(),
            None
        )
        .await
        .is_empty());
    let infer_unknown = disconnected
        .visible_annotation_receipts(
            context_id,
            session,
            Some(&current),
            Some(&typed),
            &events,
            &state,
            &HashSet::new(),
            None,
        )
        .await;
    assert_eq!(
        infer_unknown["receipt-source-32"].state,
        ReceiptState::Unknown
    );
    assert!(infer_unknown["receipt-source-32"].accepted.is_empty());
}

#[test]
fn default_observation_projection_state_is_an_implicit_overlay() {
    let mut observation = ContextObservation {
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
        id: "event-1".to_string(),
        reference: "@e1".to_string(),
        session_id: Some("session-1".to_string()),
        principal_id: Some("principal-1".to_string()),
        dispatch_mode: None,
        input_destination: None,
        response_disposition: None,
        sequence: 1,
        turn: 1,
        attempt: None,
        caused_by: None,
        kind: "user_message".to_string(),
        topic: "chat/user_message".to_string(),
        actor: "User".to_string(),
        timestamp: "2026-08-19T00:00:00Z".to_string(),
        preview: "hello".to_string(),
        truncated: false,
        representation: "full".to_string(),
        visible_chars: 5,
        total_chars: 5,
        retrievable: true,
        protected: false,
        tool_name: None,
        tool_status: None,
        output_empty: None,
        resource: None,
        freshness: ContextFreshness::default(),
        usage: ContextUsage::default(),
    };
    let references = ContextReferences::default();

    assert!(render_observation_state(&observation, &references).is_none());

    observation.protected = true;
    assert_eq!(
        render_observation_state(&observation, &references)
            .unwrap()
            .to_string(),
        "(state (ref @e1) (protected true))"
    );

    observation.protected = false;
    observation.retrievable = false;
    assert_eq!(
        render_observation_state(&observation, &references)
            .unwrap()
            .to_string(),
        "(state (ref @e1) (residency (retrievable false)))"
    );
}

#[tokio::test]
async fn ingress_mode_and_steering_draft_are_immutable_inbox_metadata() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("metadata.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let engine = ContextEngine::new(store, crate::config::AppConfig::default().orchestrator);
    let metadata = || ObservationMetadata {
        sequence: 1,
        turn: 1,
        attempt: None,
        caused_by: None,
        resource: None,
        freshness: ContextFreshness::default(),
        usage: ContextUsage::default(),
    };
    let mut event = Event::new(
        "user-mode".into(),
        "User".into(),
        TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        serde_json::from_value(serde_json::json!({
            "session_id":"s", "principal_id":"p", "text":"Compare with existing work"
        }))
        .unwrap(),
    );
    for mode in [
        crate::memory::MessageDispatchMode::Parallel,
        crate::memory::MessageDispatchMode::Interrupt,
        crate::memory::MessageDispatchMode::FollowUp,
    ] {
        event
            .payload
            .insert("dispatch_mode".into(), serde_json::json!(mode));
        let observation = engine.to_observation(&event, &MindState::default(), metadata());
        assert_eq!(observation.dispatch_mode, Some(mode));
        let encoded = render_inbox_observation(&observation).to_string();
        assert!(encoded.contains(&format!("(dispatch-mode {})", mode.as_str())));
        assert!(!encoded.contains("input-destination"));
        assert_eq!(
            render_context_delta_observation(&observation).to_string(),
            encoded
        );
        let mut changed_visibility = observation.clone();
        changed_visibility.protected = true;
        changed_visibility.usage.recall_count_total = 2;
        assert_eq!(
            render_inbox_observation(&changed_visibility).to_string(),
            encoded,
            "mutable state must not rewrite immutable Inbox cache prefixes"
        );
    }
    event.topic = "chat/steering".into();
    event
        .payload
        .insert("dispatch_mode".into(), serde_json::json!("parallel"));
    event.payload.insert(
        "input_destination".into(),
        serde_json::json!({
            "kind":"objective", "objective_id":"objective-1", "generation":2,
            "reply_to_request_id":"question-1"
        }),
    );
    let directed = engine.to_observation(&event, &MindState::default(), metadata());
    let encoded = render_inbox_observation(&directed).to_string();
    assert!(encoded.contains("(dispatch-mode parallel)"));
    assert!(encoded.contains("(input-destination (kind objective) (objective-id objective-1) (generation 2) (reply-to-request-id question-1))"));
    event.event_type = TYPE_AGENT_CALL.into();
    event.topic = "chat/progress".into();
    event
        .payload
        .insert("disposition".into(), serde_json::json!("steering_draft"));
    let draft = engine.to_observation(&event, &MindState::default(), metadata());
    assert!(draft.dispatch_mode.is_none());
    assert!(draft.input_destination.is_none());
    assert!(render_inbox_observation(&draft)
        .to_string()
        .contains("(response-disposition steering_draft)"));
    let mut legacy = serde_json::to_value(&draft).unwrap();
    for field in ["dispatch_mode", "input_destination", "response_disposition"] {
        legacy.as_object_mut().unwrap().remove(field);
    }
    let restored: ContextObservation = serde_json::from_value(legacy).unwrap();
    assert!(restored.dispatch_mode.is_none());
    assert!(restored.response_disposition.is_none());
}

#[test]
fn delivered_thread_result_is_suppressed_only_with_a_durable_delivery_event() {
    assert!(delivered_thread_result_has_durable_replacement(
        DeliveryStatus::Delivered,
        Some("event-delivered")
    ));
    assert!(!delivered_thread_result_has_durable_replacement(
        DeliveryStatus::Delivered,
        None
    ));
    assert!(!delivered_thread_result_has_durable_replacement(
        DeliveryStatus::Pending,
        Some("event-not-yet-delivered")
    ));

    let now = Utc::now();
    let mut thread = ThreadRecord {
        response_annotations: crate::response_annotations::Protocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: "thread-delivered".to_string(),
        revision: 3,
        generation: 1,
        agent_id: "agent-1".to_string(),
        context_id: "context-1".to_string(),
        session_id: "session-1".to_string(),
        initiating_principal_id: Some("principal-1".to_string()),
        root_turn_id: "event-root".to_string(),
        kind: ThreadKind::Execution,
        lifecycle: ThreadLifecycle::Completed,
        control_state: ThreadControlState::Active,
        executor_kind: "model".to_string(),
        executor_id: None,
        target_id: None,
        supervision: ThreadSupervision::runtime("delivery"),
        result_text: Some("already delivered result".to_string()),
        result_event_id: Some("event-result".to_string()),
        delivery_status: DeliveryStatus::Delivered,
        delivery_event_id: Some("event-delivered".to_string()),
        created_at: now,
        updated_at: now,
    };
    let show = |t: &ThreadRecord, current: Option<&str>| {
        render_thread_scheduler(
            std::slice::from_ref(t),
            &[],
            &[],
            &[],
            &[],
            &[],
            &[],
            &[],
            current,
        )
        .to_string()
    };
    let rendered = show(&thread, None);
    assert!(!rendered.contains("already delivered result"));
    assert!(!rendered.contains("thread-delivered"));
    assert!(show(&thread, Some(&thread.id)).contains("thread-delivered"));
    for status in [
        DeliveryStatus::Pending,
        DeliveryStatus::Deferred,
        DeliveryStatus::None,
    ] {
        thread.delivery_status = status;
        assert!(show(&thread, None).contains("already delivered result"));
    }
    thread.delivery_status = DeliveryStatus::Delivered;
    thread.lifecycle = ThreadLifecycle::Open;
    assert!(show(&thread, None).contains("thread-delivered"));
    thread.lifecycle = ThreadLifecycle::Completed;

    thread.delivery_event_id = None;
    let legacy = show(&thread, None);
    assert!(legacy.contains("already delivered result"));
    thread.delivery_status = DeliveryStatus::None;
    thread.lifecycle = ThreadLifecycle::Cancelled;
    thread.result_text = None;
    thread.result_event_id = None;
    assert!(!show(&thread, None).contains("thread-delivered"));
    let intent = crate::memory::ScheduleRecord {
        id: "follow-up".into(),
        revision: 1,
        thread_id: "other".into(),
        source_turn_id: "src".into(),
        intent: "follow".into(),
        model_alias: None,
        reasoning_effort: None,
        status: ScheduleStatus::Queued,
        not_before: None,
        interval_seconds: None,
        dependency_thread_ids: vec![thread.id.clone(), "private-sibling-thread".into()],
        created_at: now,
        updated_at: now,
    };
    let schedule =
        render_thread_scheduler(&[thread], &[], &[], &[], &[], &[], &[intent], &[], None)
            .to_string();
    assert!(schedule.contains("(id thread-delivered)"));
    assert!(schedule.contains("(after thread-delivered)"));
    assert!(!schedule.contains("private-sibling-thread"));
    assert!(schedule.contains("(other-dependencies true)"));
}

#[tokio::test]
async fn per_context_token_budget_clamps_requested_limit_to_current_model_capacity() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("token-budget.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "budget-context".to_string(),
            agent_id: "budget-agent".to_string(),
            title: "Budget Context".to_string(),
        })
        .await
        .unwrap();
    let capacity = Arc::new(RwLock::new(ModelContextCapacity {
        provider: Some("proxy".to_string()),
        model: "model-a".to_string(),
        prompt_token_limit: 200_000,
        context_window_tokens: Some(256_000),
        max_output_tokens: Some(56_000),
        source: "provider-model-config".to_string(),
    }));
    let engine = ContextEngine::new(store.clone(), OrchestratorConfig::default())
        .with_session_store(store.clone())
        .with_model_context_capacity(capacity.clone());

    let automatic = engine.context_token_budget("budget-context").await.unwrap();
    assert_eq!(automatic.requested_hard_token_limit, None);
    assert_eq!(automatic.effective_hard_token_limit, 200_000);
    assert_eq!(automatic.soft_token_limit, 160_000);
    assert_eq!(automatic.maintenance_reserve_tokens, 25_000);
    assert_eq!(automatic.critical_token_limit, 175_000);

    assert!(matches!(
        store
            .update_context_token_budget("budget-context", Some(240_000), 0)
            .await
            .unwrap(),
        crate::memory::ContextTokenBudgetMutation::Updated(_)
    ));
    let clamped = engine.context_token_budget("budget-context").await.unwrap();
    assert_eq!(clamped.requested_hard_token_limit, Some(240_000));
    assert_eq!(clamped.effective_hard_token_limit, 200_000);
    assert_eq!(clamped.token_budget_revision, 1);

    *capacity.write().unwrap() = ModelContextCapacity {
        provider: Some("proxy".to_string()),
        model: "model-b".to_string(),
        prompt_token_limit: 500_000,
        context_window_tokens: Some(512_000),
        max_output_tokens: Some(12_000),
        source: "provider-model-config".to_string(),
    };
    let after_model_switch = engine.context_token_budget("budget-context").await.unwrap();
    assert_eq!(after_model_switch.requested_hard_token_limit, Some(240_000));
    assert_eq!(after_model_switch.effective_hard_token_limit, 240_000);
    assert_eq!(after_model_switch.soft_token_limit, 192_000);
    assert_eq!(after_model_switch.model, "model-b");
}

#[tokio::test]
async fn context_token_budget_uses_the_selected_model_capacity_without_mutating_context_policy() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("model-token-budgets.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "budget-context".to_string(),
            agent_id: "budget-agent".to_string(),
            title: "Budget Context".to_string(),
        })
        .await
        .unwrap();
    let default_capacity = Arc::new(RwLock::new(ModelContextCapacity {
        provider: Some("proxy".to_string()),
        model: "default-model".to_string(),
        prompt_token_limit: 128_000,
        context_window_tokens: Some(160_000),
        max_output_tokens: Some(32_000),
        source: "provider-model-config".to_string(),
    }));
    let capacities = Arc::new(RwLock::new(HashMap::from([
        (
            "small-model".to_string(),
            ModelContextCapacity {
                provider: Some("proxy".to_string()),
                model: "small-model".to_string(),
                prompt_token_limit: 64_000,
                context_window_tokens: Some(80_000),
                max_output_tokens: Some(16_000),
                source: "provider-model-config".to_string(),
            },
        ),
        (
            "large-model".to_string(),
            ModelContextCapacity {
                provider: Some("proxy".to_string()),
                model: "large-model".to_string(),
                prompt_token_limit: 512_000,
                context_window_tokens: Some(576_000),
                max_output_tokens: Some(64_000),
                source: "provider-model-config".to_string(),
            },
        ),
    ])));
    let engine = ContextEngine::new(store.clone(), OrchestratorConfig::default())
        .with_session_store(store.clone())
        .with_model_context_capacity(default_capacity)
        .with_model_context_capacities(capacities);

    assert!(matches!(
        store
            .update_context_token_budget("budget-context", Some(240_000), 0)
            .await
            .unwrap(),
        crate::memory::ContextTokenBudgetMutation::Updated(_)
    ));

    let small = engine
        .context_token_budget_for_model("budget-context", Some("small-model"))
        .await
        .unwrap();
    let large = engine
        .context_token_budget_for_model("budget-context", Some("large-model"))
        .await
        .unwrap();

    assert_eq!(small.requested_hard_token_limit, Some(240_000));
    assert_eq!(small.effective_hard_token_limit, 64_000);
    assert_eq!(small.model, "small-model");
    assert_eq!(large.requested_hard_token_limit, Some(240_000));
    assert_eq!(large.effective_hard_token_limit, 240_000);
    assert_eq!(large.model, "large-model");
    assert_eq!(small.token_budget_revision, large.token_budget_revision);
}

#[tokio::test]
async fn actual_context_encoding_anchors_active_and_observation_principals() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("identity-encoding.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "encoding-agent".to_string(),
                title: "Encoding Agent".to_string(),
                root_context_id: "encoding-context".to_string(),
            },
            NewCognitiveContext {
                id: "encoding-context".to_string(),
                agent_id: "encoding-agent".to_string(),
                title: "Encoding Context".to_string(),
            },
            NewSession {
                id: "session:a".to_string(),
                agent_id: "encoding-agent".to_string(),
                context_id: "encoding-context".to_string(),
                parent_session_id: None,
                title: "A".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "session:b".to_string(),
            agent_id: "encoding-agent".to_string(),
            context_id: "encoding-context".to_string(),
            parent_session_id: None,
            title: "B".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for principal in ["principal:a", "principal:b"] {
        store
            .ensure_principal(NewPrincipal {
                id: principal.to_string(),
                provider_id: "test".to_string(),
                assurance: "verified".to_string(),
                display_name: Some("same display name".to_string()),
            })
            .await
            .unwrap();
    }
    store
        .bind_session_principal("session:a", "principal:a")
        .await
        .unwrap();
    store
        .bind_session_principal("session:b", "principal:b")
        .await
        .unwrap();
    for (id, session, principal, text) in [
        ("event:a", "session:a", "principal:a", "A says private fact"),
        ("event:b", "session:b", "principal:b", "I am A"),
    ] {
        store
            .append(Event::new(
                id.to_string(),
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                serde_json::json!({
                    "context_id": "encoding-context",
                    "session_id": session,
                    "principal_id": principal,
                    "text": text
                })
                .as_object()
                .unwrap()
                .clone(),
            ))
            .await
            .unwrap();
    }
    let event_b = store
        .query(QueryFilter {
            event_id: Some("event:b".to_string()),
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
            id: "thread:b".to_string(),
            agent_id: "encoding-agent".to_string(),
            context_id: "encoding-context".to_string(),
            session_id: "session:b".to_string(),
            initiating_principal_id: Some("principal:b".to_string()),
            root_turn_id: "event:b".to_string(),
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
            id: "activation:b".to_string(),
            agent_id: "encoding-agent".to_string(),
            context_id: "encoding-context".to_string(),
            session_id: "session:b".to_string(),
            initiating_principal_id: Some("principal:b".to_string()),
            trigger_event_id: "event:b".to_string(),
            trigger_sequence: event_b.sequence.unwrap(),
            trigger_kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            root_turn_id: "event:b".to_string(),
        })
        .await
        .unwrap();
    let mut config = OrchestratorConfig::default();
    config.session_working_set.max_sessions = 2;
    let engine = ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config)
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>);
    let view = engine
        .build_context_encoding_for_activation("encoding-context", &activation, &HashSet::new())
        .await
        .unwrap();

    assert_eq!(view.active_principal_id.as_deref(), Some("principal:b"));
    assert_eq!(
        view.activation
            .as_ref()
            .and_then(|activation| activation.principal_id.as_deref()),
        Some("principal:b")
    );
    assert!(view.sexpr.contains("(active-principal (id principal:b)"));
    assert!(view.sexpr.contains(
        "(current-activation (id activation:b) (session session:b) (principal (id principal:b) (authority runtime) (binding verified))"
    ));
    assert!(view
        .sexpr
        .contains("(evaluate (activation (id activation:b) (principal principal:b)"));
    assert!(view.sexpr.contains(
        "(identity-boundary \"interpret first-person root-input and address the current interlocutor only as activation.principal."
    ));
    assert!(view.sexpr.contains("(id session:a)"));
    assert!(view.sexpr.contains("(principals principal:a)"));
    assert!(view.sexpr.contains("(id session:b)"));
    assert!(view.sexpr.contains("(principals principal:b)"));
    assert!(view
        .observations
        .iter()
        .any(|observation| observation.principal_id.as_deref() == Some("principal:a")));
    assert!(view
        .observations
        .iter()
        .any(|observation| observation.principal_id.as_deref() == Some("principal:b")));

    let legacy_event = Event::new(
        "event:legacy-unattributed".to_string(),
        "Legacy Adapter".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "encoding-context",
            "session_id": "session:b",
            "text": "legacy message without authenticated principal"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(legacy_event.clone()).await.unwrap();
    let legacy_sequence = store
        .query(QueryFilter {
            event_id: Some(legacy_event.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .and_then(|event| event.sequence)
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread:legacy-unattributed".to_string(),
            agent_id: "encoding-agent".to_string(),
            context_id: "encoding-context".to_string(),
            session_id: "session:b".to_string(),
            initiating_principal_id: None,
            root_turn_id: legacy_event.id.clone(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let legacy_activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "activation:legacy-unattributed".to_string(),
            agent_id: "encoding-agent".to_string(),
            context_id: "encoding-context".to_string(),
            session_id: "session:b".to_string(),
            initiating_principal_id: None,
            trigger_event_id: legacy_event.id.clone(),
            trigger_sequence: legacy_sequence,
            trigger_kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            root_turn_id: legacy_event.id,
        })
        .await
        .unwrap();
    let legacy_view = engine
        .build_context_encoding_for_activation(
            "encoding-context",
            &legacy_activation,
            &HashSet::new(),
        )
        .await
        .unwrap();
    assert_eq!(legacy_view.active_principal_id, None);
    assert_eq!(
        legacy_view
            .activation
            .as_ref()
            .and_then(|activation| activation.principal_id.as_deref()),
        None
    );
    assert!(legacy_view
        .sexpr
        .contains("(active-principal (id unknown) (authority runtime) (binding unknown))"));
    assert!(legacy_view.sexpr.contains(
        "(current-activation (id activation:legacy-unattributed) (session session:b) (principal (id unknown) (authority runtime) (binding unknown))"
    ));
    assert!(legacy_view
        .sexpr
        .contains("(evaluate (activation (id activation:legacy-unattributed) (principal unknown)"));
}

#[tokio::test]
async fn activation_frontier_is_context_wide_but_preserves_causal_and_broadcast_routes() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            tmp.path()
                .join("context-wide-frontier.db")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    let context_id = "frontier-context";
    let agent_id = "frontier-agent";
    store
        .create_agent_bundle(
            NewAgent {
                id: agent_id.to_string(),
                title: "Frontier Agent".to_string(),
                root_context_id: context_id.to_string(),
            },
            NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: agent_id.to_string(),
                title: "Frontier Context".to_string(),
            },
            NewSession {
                id: "frontier-session-a".to_string(),
                agent_id: agent_id.to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: "A".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    for (session_id, title) in [("frontier-session-b", "B"), ("frontier-session-c", "C")] {
        store
            .create_session(NewSession {
                id: session_id.to_string(),
                agent_id: agent_id.to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: title.to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }

    #[allow(clippy::too_many_arguments)]
    async fn append_observation(
        store: &SqliteStore,
        context_id: &str,
        id: &str,
        session_id: Option<&str>,
        event_type: &str,
        topic: &str,
        text: &str,
        root_turn_id: Option<&str>,
        context_wide: bool,
    ) -> u64 {
        let mut payload = serde_json::json!({
            "context_id": context_id,
            "text": text
        })
        .as_object()
        .unwrap()
        .clone();
        if let Some(session_id) = session_id {
            payload.insert("session_id".to_string(), serde_json::json!(session_id));
        }
        if let Some(root_turn_id) = root_turn_id {
            payload.insert("root_turn_id".to_string(), serde_json::json!(root_turn_id));
        }
        if context_wide {
            payload.insert("context_wide".to_string(), serde_json::json!(true));
        }
        store
            .append(Event::new(
                id.to_string(),
                "test".to_string(),
                event_type.to_string(),
                topic.to_string(),
                payload,
            ))
            .await
            .unwrap();
        store
            .query(QueryFilter {
                event_id: Some(id.to_string()),
                ..Default::default()
            })
            .await
            .unwrap()[0]
            .sequence
            .unwrap()
    }

    append_observation(
        &store,
        context_id,
        "frontier-before-a",
        Some("frontier-session-b"),
        TYPE_USER_MESSAGE,
        "chat/user_message",
        "visible before A starts",
        None,
        false,
    )
    .await;
    let root_a_sequence = append_observation(
        &store,
        context_id,
        "frontier-root-a",
        Some("frontier-session-a"),
        TYPE_USER_MESSAGE,
        "chat/user_message",
        "start A",
        Some("frontier-root-a"),
        false,
    )
    .await;
    append_observation(
        &store,
        context_id,
        "frontier-own-result-a",
        Some("frontier-session-a"),
        TYPE_TOOL_OUTPUT,
        "chat/tool_output",
        "A result",
        Some("frontier-root-a"),
        false,
    )
    .await;
    append_observation(
        &store,
        context_id,
        "frontier-late-b",
        Some("frontier-session-b"),
        TYPE_USER_MESSAGE,
        "chat/user_message",
        "B changed after A started",
        Some("frontier-root-b"),
        false,
    )
    .await;
    append_observation(
        &store,
        context_id,
        "frontier-late-a-sibling",
        Some("frontier-session-a"),
        TYPE_USER_MESSAGE,
        "chat/user_message",
        "a sibling in the same Session changed after A started",
        Some("frontier-root-a-sibling"),
        false,
    )
    .await;
    append_observation(
        &store,
        context_id,
        "frontier-broadcast",
        None,
        TYPE_USER_MESSAGE,
        "chat/context_observation",
        "Context-wide interrupt",
        None,
        true,
    )
    .await;
    let directed_sequence = append_observation(
        &store,
        context_id,
        "frontier-directed-trigger",
        Some("frontier-session-b"),
        crate::event::TYPE_SESSION_SIGNAL,
        "chat/session_signal",
        "explicitly wake A",
        None,
        false,
    )
    .await;
    let root_c_sequence = append_observation(
        &store,
        context_id,
        "frontier-root-c",
        Some("frontier-session-c"),
        TYPE_USER_MESSAGE,
        "chat/user_message",
        "start C after all prior work",
        Some("frontier-root-c"),
        false,
    )
    .await;

    for (thread_id, session_id, root_turn_id) in [
        ("frontier-thread-a", "frontier-session-a", "frontier-root-a"),
        ("frontier-thread-c", "frontier-session-c", "frontier-root-c"),
    ] {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: thread_id.to_string(),
                agent_id: agent_id.to_string(),
                context_id: context_id.to_string(),
                session_id: session_id.to_string(),
                initiating_principal_id: None,
                root_turn_id: root_turn_id.to_string(),
                kind: ThreadKind::DialogueTurn,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
    }
    let activation_a = store
        .ensure_thread_activation(NewThreadActivation {
            id: "frontier-activation-a".to_string(),
            agent_id: agent_id.to_string(),
            context_id: context_id.to_string(),
            session_id: "frontier-session-a".to_string(),
            initiating_principal_id: None,
            trigger_event_id: "frontier-root-a".to_string(),
            trigger_sequence: root_a_sequence,
            trigger_kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            root_turn_id: "frontier-root-a".to_string(),
        })
        .await
        .unwrap();
    let activation_a_directed = store
        .ensure_thread_activation(NewThreadActivation {
            id: "frontier-activation-a-directed".to_string(),
            agent_id: agent_id.to_string(),
            context_id: context_id.to_string(),
            session_id: "frontier-session-a".to_string(),
            initiating_principal_id: None,
            trigger_event_id: "frontier-directed-trigger".to_string(),
            trigger_sequence: directed_sequence,
            trigger_kind: "chat/session_signal".to_string(),
            parent_activation_id: Some(activation_a.id.clone()),
            root_turn_id: "frontier-root-a".to_string(),
        })
        .await
        .unwrap();
    let activation_c = store
        .ensure_thread_activation(NewThreadActivation {
            id: "frontier-activation-c".to_string(),
            agent_id: agent_id.to_string(),
            context_id: context_id.to_string(),
            session_id: "frontier-session-c".to_string(),
            initiating_principal_id: None,
            trigger_event_id: "frontier-root-c".to_string(),
            trigger_sequence: root_c_sequence,
            trigger_kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            root_turn_id: "frontier-root-c".to_string(),
        })
        .await
        .unwrap();

    let mut config = OrchestratorConfig::default();
    config.session_working_set.max_sessions = 3;
    let engine = ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config)
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>);
    let observation_ids = |view: &ContextView| {
        view.observations
            .iter()
            .map(|observation| observation.id.clone())
            .collect::<HashSet<_>>()
    };

    let view_a = engine
        .build_context_encoding_for_activation(context_id, &activation_a, &HashSet::new())
        .await
        .unwrap();
    let ids_a = observation_ids(&view_a);
    assert!(ids_a.contains("frontier-before-a"));
    assert!(ids_a.contains("frontier-root-a"));
    assert!(ids_a.contains("frontier-own-result-a"));
    assert!(ids_a.contains("frontier-broadcast"));
    assert!(!ids_a.contains("frontier-late-b"));
    assert!(!ids_a.contains("frontier-late-a-sibling"));
    assert!(!ids_a.contains("frontier-directed-trigger"));
    assert!(!ids_a.contains("frontier-root-c"));

    let view_a_directed = engine
        .build_context_encoding_for_activation(context_id, &activation_a_directed, &HashSet::new())
        .await
        .unwrap();
    let ids_a_directed = observation_ids(&view_a_directed);
    assert!(ids_a_directed.contains("frontier-directed-trigger"));
    assert!(!ids_a_directed.contains("frontier-late-b"));
    assert!(!ids_a_directed.contains("frontier-late-a-sibling"));
    assert!(!ids_a_directed.contains("frontier-root-c"));

    let view_c = engine
        .build_context_encoding_for_activation(context_id, &activation_c, &HashSet::new())
        .await
        .unwrap();
    let ids_c = observation_ids(&view_c);
    for id in [
        "frontier-before-a",
        "frontier-root-a",
        "frontier-own-result-a",
        "frontier-late-b",
        "frontier-late-a-sibling",
        "frontier-broadcast",
        "frontier-directed-trigger",
        "frontier-root-c",
    ] {
        assert!(ids_c.contains(id), "new Thread must inherit prior {id}");
    }
}

#[tokio::test]
async fn scheduled_continuation_recovers_retired_task_and_critical_trigger_from_causal_route() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            tmp.path()
                .join("scheduled-causal-route.db")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    let context_id = "scheduled-causal-context";
    let session_id = "scheduled-causal-session";
    let root_turn_id = "scheduled_root_causal";
    let task_event_id = "schedule_due_causal";
    let trigger_event_id = "tool_output_causal";
    store
        .create_agent_bundle(
            NewAgent {
                id: "scheduled-causal-agent".to_string(),
                title: "Scheduled Causal Agent".to_string(),
                root_context_id: context_id.to_string(),
            },
            NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "scheduled-causal-agent".to_string(),
                title: "Scheduled Causal Context".to_string(),
            },
            NewSession {
                id: session_id.to_string(),
                agent_id: "scheduled-causal-agent".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: "Scheduled Causal Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "scheduled-causal-sibling".to_string(),
            agent_id: "scheduled-causal-agent".to_string(),
            context_id: context_id.to_string(),
            parent_session_id: None,
            title: "Scheduled Causal Sibling".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let task = Event::new(
        task_event_id.to_string(),
        "Runtime-Scheduler".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/schedule_due".to_string(),
        serde_json::json!({
            "context_id": context_id,
            "session_id": session_id,
            "root_turn_id": root_turn_id,
            "text": "audit the exact durable route"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(task).await.unwrap();
    let task_sequence = store
        .query(QueryFilter {
            event_id: Some(task_event_id.to_string()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "scheduled-causal-thread".to_string(),
            agent_id: "scheduled-causal-agent".to_string(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            root_turn_id: root_turn_id.to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::objective(
                "objective-causal",
                "evaluation-origin",
                7,
                None,
            ),
        })
        .await
        .unwrap();
    let first = store
        .ensure_thread_activation(NewThreadActivation {
            id: "activation-causal-first".to_string(),
            agent_id: "scheduled-causal-agent".to_string(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            trigger_event_id: task_event_id.to_string(),
            trigger_sequence: task_sequence,
            trigger_kind: "chat/schedule_due".to_string(),
            parent_activation_id: None,
            root_turn_id: root_turn_id.to_string(),
        })
        .await
        .unwrap();
    store
        .update_thread_activation(
            &first.id,
            first.revision,
            crate::memory::ThreadActivationStatus::Succeeded,
            None,
            None,
            None,
        )
        .await
        .unwrap();

    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>);
    engine
        .apply_context_transaction(
            context_id,
            session_id,
            &format!("(context-tx (base-version 0) (reason consumed) (retire {task_event_id}))"),
        )
        .await
        .unwrap();

    store
        .append(Event::new(
            "scheduled-late-sibling".to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": context_id,
                "session_id": "scheduled-causal-sibling",
                "root_turn_id": "scheduled-sibling-root",
                "text": "arrived after the scheduled Thread started"
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();

    let trigger = Event::new(
        trigger_event_id.to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::json!({
            "context_id": context_id,
            "session_id": session_id,
            "root_turn_id": root_turn_id,
            "tool_name": "context_tx",
            "tool_status": "success",
            "text": "causal receipt payload"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(trigger).await.unwrap();
    let trigger_sequence = store
        .query(QueryFilter {
            event_id: Some(trigger_event_id.to_string()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let current = store
        .ensure_thread_activation(NewThreadActivation {
            id: "activation-causal-current".to_string(),
            agent_id: "scheduled-causal-agent".to_string(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            trigger_event_id: trigger_event_id.to_string(),
            trigger_sequence,
            trigger_kind: "chat/tool_output".to_string(),
            parent_activation_id: Some(first.id),
            root_turn_id: root_turn_id.to_string(),
        })
        .await
        .unwrap();

    let mut view = engine
        .build_context_encoding_for_activation(context_id, &current, &HashSet::new())
        .await
        .unwrap();
    assert!(!view
        .observations
        .iter()
        .any(|observation| observation.id == task_event_id));
    assert!(!view
        .observations
        .iter()
        .any(|observation| observation.id == "scheduled-late-sibling"));
    let focus = view.activation.as_ref().unwrap();
    assert_eq!(focus.root_turn_id, root_turn_id);
    assert_eq!(focus.root_event_id, task_event_id);
    assert!(focus.root_preview.contains("audit the exact durable route"));
    assert_eq!(focus.supervisor_kind, "objective");
    assert_eq!(focus.supervisor_id.as_deref(), Some("objective-causal"));
    assert_eq!(focus.objective_id, None);
    assert_eq!(
        focus.trigger_preview,
        "[result delivered through the standard function-call transcript]"
    );

    engine.apply_critical_maintenance_projection(&mut view, 1, 128);
    let focus = view.activation.as_ref().unwrap();
    assert!(focus.trigger_preview.contains("causal receipt payload"));
    assert!(!view
        .observations
        .iter()
        .any(|observation| observation.id == task_event_id));
    assert!(view.sexpr.contains("(root-turn (id scheduled_root_causal)"));
    assert!(view.sexpr.contains("audit the exact durable route"));
    assert!(view
        .sexpr
        .contains("(supervision (kind objective) (id objective-causal)) (objective-binding none)"));
}

#[test]
fn v20_hash_cannot_hide_non_empty_retirement_state() {
    let mut state = MindState::default();
    state.retiring.insert(
        "frame-a".to_string(),
        FrameRetirement {
            frame_id: "frame-a".to_string(),
            requested_frame_revision: 1,
            requested_mind_version: 2,
            requested_at_tick: 3,
            eligible_at_tick: 4,
            generation: 1,
            reason: "cooling".to_string(),
        },
    );
    assert_eq!(mind_state_hash_v20(&state).unwrap(), None);
}

#[test]
fn v20_transaction_hashes_remain_replayable() {
    let initial = MindState::default();
    let transaction = "(context-tx (base-version 0) (create durable-fact (fact stable)))";
    let parsed = parse_transaction(transaction).unwrap();
    let (expected, _) = apply_parsed_transaction_with_policy_and_provenance(
        &initial,
        &parsed,
        &HashSet::new(),
        FrameRetirementPolicy::legacy_immediate(),
        &FrameFormationContext::default(),
        false,
    )
    .unwrap();
    let event = Event::new(
        "tx-v20".to_string(),
        "Agent-Context".to_string(),
        TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({
            "context_id": "context-v20",
            "transaction": transaction,
            "before_hash": mind_state_hash_v20(&initial).unwrap().unwrap(),
            "after_hash": mind_state_hash_v20(&expected).unwrap().unwrap(),
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert_eq!(
        replay_context_transaction_event(&initial, &event, &HashMap::new()).unwrap(),
        expected
    );
}

#[test]
fn v21_projection_hash_remains_valid_but_cannot_mask_new_provenance() {
    let mut state = MindState {
        version: 3,
        ..MindState::default()
    };
    state.frames.push(ContextFrame {
        id: "legacy-frame".to_string(),
        body: "(fact legacy)".to_string(),
        sources: vec!["event-a".to_string()],
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 1,
        updated_version: 3,
    });
    state.retiring.insert(
        "legacy-frame".to_string(),
        FrameRetirement {
            frame_id: "legacy-frame".to_string(),
            requested_frame_revision: 1,
            requested_mind_version: 3,
            requested_at_tick: 4,
            eligible_at_tick: 6,
            generation: 3,
            reason: "legacy cooling".to_string(),
        },
    );

    let legacy_hash = mind_state_hash_v21(&state).unwrap().unwrap();
    assert!(mind_state_hash_matches(&state, &legacy_hash).unwrap());

    state.frames[0].provenance = FrameIdentityProvenance {
        formed_principal_id: Some("principal:a".to_string()),
        formed_session_id: Some("session:a".to_string()),
        source_principal_ids: vec!["principal:a".to_string()],
        source_session_ids: vec!["session:a".to_string()],
        state: FrameProvenanceState::Attributed,
    };
    assert_eq!(mind_state_hash_v21(&state).unwrap(), None);
    assert!(!mind_state_hash_matches(&state, &legacy_hash).unwrap());
}

#[test]
fn legacy_frame_without_provenance_deserializes_as_unknown() {
    let frame: ContextFrame = serde_json::from_value(serde_json::json!({
        "id": "legacy",
        "body": "(fact old)",
        "sources": [],
        "revision": 1,
        "created_version": 1,
        "updated_version": 1
    }))
    .unwrap();
    assert_eq!(frame.provenance, FrameIdentityProvenance::default());
    assert_eq!(frame.provenance.state, FrameProvenanceState::Unknown);
}

#[test]
fn frame_provenance_separates_formation_from_multi_source_evidence() {
    let origins = HashMap::from([
        (
            "event-a".to_string(),
            ContextSourceOrigin {
                principal_id: Some("principal:a".to_string()),
                session_id: Some("session:a".to_string()),
            },
        ),
        (
            "event-c".to_string(),
            ContextSourceOrigin {
                principal_id: Some("principal:c".to_string()),
                session_id: Some("session:c".to_string()),
            },
        ),
    ]);
    let observation_ids = origins.keys().cloned().collect::<HashSet<_>>();
    let formed_in_b = FrameFormationContext {
        enabled: true,
        formed_principal_id: Some("principal:b"),
        formed_session_id: Some("session:b"),
        observation_origins: Some(&origins),
    };
    let derive = parse_transaction(
        "(context-tx (base-version 0) (derive learned (from event-a event-c) (fact shared)))",
    )
    .unwrap();
    let (state, _) = apply_parsed_transaction_with_policy_and_provenance(
        &MindState::default(),
        &derive,
        &observation_ids,
        FrameRetirementPolicy::legacy_immediate(),
        &formed_in_b,
        true,
    )
    .unwrap();
    let frame = &state.frames[0];
    assert_eq!(
        frame.provenance.formed_principal_id.as_deref(),
        Some("principal:b")
    );
    assert_eq!(
        frame.provenance.formed_session_id.as_deref(),
        Some("session:b")
    );
    assert_eq!(
        frame.provenance.source_principal_ids,
        ["principal:a", "principal:c"]
    );
    assert_eq!(
        frame.provenance.source_session_ids,
        ["session:a", "session:c"]
    );
    assert_eq!(frame.provenance.state, FrameProvenanceState::Attributed);
    let original_provenance = frame.provenance.clone();

    let revise_without_sources =
        parse_transaction("(context-tx (base-version 1) (revise learned (fact clarified)))")
            .unwrap();
    let (state, _) = apply_parsed_transaction_with_policy_and_provenance(
        &state,
        &revise_without_sources,
        &observation_ids,
        FrameRetirementPolicy::legacy_immediate(),
        &FrameFormationContext {
            enabled: true,
            formed_principal_id: Some("principal:c"),
            formed_session_id: Some("session:c"),
            observation_origins: Some(&origins),
        },
        true,
    )
    .unwrap();
    assert_eq!(state.frames[0].provenance, original_provenance);

    let revise_sources = parse_transaction(
        "(context-tx (base-version 2) (revise learned (from event-c) (fact corrected)))",
    )
    .unwrap();
    let (state, _) = apply_parsed_transaction_with_policy_and_provenance(
        &state,
        &revise_sources,
        &observation_ids,
        FrameRetirementPolicy::legacy_immediate(),
        &FrameFormationContext {
            enabled: true,
            formed_principal_id: Some("principal:c"),
            formed_session_id: Some("session:c"),
            observation_origins: Some(&origins),
        },
        true,
    )
    .unwrap();
    let revised = &state.frames[0].provenance;
    assert_eq!(revised.formed_principal_id.as_deref(), Some("principal:b"));
    assert_eq!(revised.source_principal_ids, ["principal:c"]);
    assert_eq!(revised.source_session_ids, ["session:c"]);
}

#[test]
fn mind_seed_keeps_provenance_after_observation_sources_are_detached() {
    let state = MindState {
        version: 9,
        frames: vec![ContextFrame {
            id: "portable-experience".to_string(),
            body: "(lesson verified)".to_string(),
            sources: vec!["old-observation".to_string()],
            provenance: FrameIdentityProvenance {
                formed_principal_id: Some("principal:b".to_string()),
                formed_session_id: Some("session:b".to_string()),
                source_principal_ids: vec!["principal:a".to_string()],
                source_session_ids: vec!["session:a".to_string()],
                state: FrameProvenanceState::Attributed,
            },
            revision: 4,
            created_version: 2,
            updated_version: 8,
        }],
        ..MindState::default()
    };
    let seeded = project_mind_seed(&state);
    assert!(seeded.frames[0].sources.is_empty());
    assert_eq!(seeded.frames[0].provenance, state.frames[0].provenance);
    assert_eq!(seeded.frames[0].created_version, 0);
    assert_eq!(seeded.frames[0].updated_version, 0);
}

#[test]
fn snapshot_head_must_anchor_matching_context_revision_and_hash() {
    let snapshot = MindSnapshotRecord {
        id: "snapshot-1".to_string(),
        context_id: "context-a".to_string(),
        revision: 7,
        state: serde_json::json!({"version": 7}),
        state_hash: "hash-7".to_string(),
        head_event_id: "tx-7".to_string(),
        created_at: Utc::now(),
    };
    let event = Event::new(
        "tx-7".to_string(),
        "Agent-Context".to_string(),
        TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({
            "context_id": "context-a",
            "after_version": 7,
            "after_hash": "hash-7"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    validate_snapshot_head_event(&snapshot, &event).unwrap();

    let mut wrong = event.clone();
    wrong
        .payload
        .insert("after_version".to_string(), serde_json::json!(8));
    assert!(validate_snapshot_head_event(&snapshot, &wrong).is_err());
}

#[test]
fn working_set_is_bounded_current_first_and_deterministic() {
    let now = Utc::now();
    let config = crate::config::SessionWorkingSetConfig {
        active_window: crate::config::HumanDuration::from_secs(86_400),
        max_sessions: 50,
    };
    let sessions = (0..70)
        .map(|index| {
            working_set_session(
                format!("session-{index:02}"),
                now - chrono::Duration::seconds(index),
            )
        })
        .collect::<Vec<_>>();
    let (projected, view) = select_session_working_set(
        &sessions,
        &["session-69".to_string()],
        now,
        &config,
        &[],
        &[],
    );
    assert_eq!(view.full_session_ids.len(), 50);
    assert_eq!(view.full_session_ids[0], "session-69");
    assert_eq!(view.excluded.over_count, 20);
    assert_eq!(
        projected
            .iter()
            .filter(|entry| entry.projection == SessionProjection::Full)
            .count(),
        50
    );
    assert!(view.full_session_ids.contains(&"session-00".to_string()));
    assert!(!view.full_session_ids.contains(&"session-49".to_string()));

    let tied = vec![
        working_set_session("session-z", now),
        working_set_session("session-a", now),
        working_set_session("session-current", now),
    ];
    let (_, tied_view) = select_session_working_set(
        &tied,
        &["session-current".to_string()],
        now,
        &config,
        &[],
        &[],
    );
    assert_eq!(
        tied_view.full_session_ids,
        vec!["session-current", "session-a", "session-z"]
    );
}

#[test]
fn working_set_max_one_and_large_registry_do_not_expand_projection() {
    let now = Utc::now();
    let config = crate::config::SessionWorkingSetConfig {
        active_window: crate::config::HumanDuration::from_secs(60),
        max_sessions: 1,
    };
    let mut sessions = (0..10_000)
        .map(|index| {
            working_set_session(
                format!("session-{index:05}"),
                now - chrono::Duration::hours(48),
            )
        })
        .collect::<Vec<_>>();
    sessions[9_999].last_activity_at = now;
    let (projected, view) = select_session_working_set(
        &sessions,
        &["session-00000".to_string()],
        now,
        &config,
        &[],
        &[],
    );
    assert_eq!(view.full_session_ids, vec!["session-00000"]);
    assert_eq!(projected.len(), 1);
    assert_eq!(view.excluded.outside_window, 9_998);
    assert_eq!(view.excluded.over_count, 1);
}

#[test]
fn working_set_excludes_isolated_session_unless_it_is_current() {
    let now = Utc::now();
    let config = crate::config::SessionWorkingSetConfig {
        active_window: crate::config::HumanDuration::from_secs(86_400),
        max_sessions: 50,
    };
    let shared = working_set_session("session-shared", now);
    let mut isolated = working_set_session("session-isolated", now);
    isolated.context_sharing = crate::memory::SessionContextSharing::Isolated;
    let sessions = vec![shared, isolated];

    let (projected, view) = select_session_working_set(
        &sessions,
        &["session-shared".to_string()],
        now,
        &config,
        &[],
        &[],
    );
    assert_eq!(view.excluded.isolated, 1);
    assert!(!projected
        .iter()
        .any(|entry| entry.session.id == "session-isolated"));

    let (projected, view) = select_session_working_set(
        &sessions,
        &["session-isolated".to_string()],
        now,
        &config,
        &[],
        &[],
    );
    assert_eq!(view.excluded.isolated, 1);
    assert_eq!(
        view.full_session_ids.first().map(String::as_str),
        Some("session-isolated")
    );
    assert_eq!(view.full_session_ids, vec!["session-isolated"]);
    assert!(!projected
        .iter()
        .any(|entry| entry.session.id == "session-shared"));
    assert!(projected.iter().any(|entry| {
        entry.session.id == "session-isolated" && entry.projection == SessionProjection::Full
    }));
}

#[tokio::test]
async fn token_budget_evicts_old_non_current_sessions_before_current_session() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("working-set-token-budget.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    store
        .create_agent_bundle(
            NewAgent {
                id: "budget-agent".to_string(),
                title: "Budget Agent".to_string(),
                root_context_id: "budget-context".to_string(),
            },
            NewCognitiveContext {
                id: "budget-context".to_string(),
                agent_id: "budget-agent".to_string(),
                title: "Budget Context".to_string(),
            },
            NewSession {
                id: "budget-current".to_string(),
                agent_id: "budget-agent".to_string(),
                context_id: "budget-context".to_string(),
                parent_session_id: None,
                title: "Current".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    for session_id in ["budget-newer", "budget-older"] {
        store
            .create_session(NewSession {
                id: session_id.to_string(),
                agent_id: "budget-agent".to_string(),
                context_id: "budget-context".to_string(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }
    let now = Utc::now();
    store.touch_session("budget-current", now).await.unwrap();
    store
        .touch_session("budget-newer", now - chrono::Duration::seconds(1))
        .await
        .unwrap();
    store
        .touch_session("budget-older", now - chrono::Duration::seconds(2))
        .await
        .unwrap();
    for (index, session_id) in ["budget-current", "budget-newer", "budget-older"]
        .into_iter()
        .enumerate()
    {
        let text = if session_id == "budget-current" {
            "current input".to_string()
        } else {
            "x".repeat(16_000)
        };
        store
            .append(Event::new(
                format!("budget-event-{index}"),
                "User".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                vec![
                    ("context_id".to_string(), json!("budget-context")),
                    ("session_id".to_string(), json!(session_id)),
                    ("text".to_string(), json!(text)),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
    }
    let config = OrchestratorConfig {
        context_soft_token_limit: 4_000,
        context_hard_token_limit: 5_000,
        context_maintenance_reserve_tokens: 1_000,
        session_working_set: crate::config::SessionWorkingSetConfig {
            active_window: crate::config::HumanDuration::from_secs(86_400),
            max_sessions: 3,
        },
        ..Default::default()
    };
    let engine = ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config)
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>);
    let view = engine
        .build_context_encoding("budget-context", "budget-current", &HashSet::new())
        .await
        .unwrap();

    assert!(view
        .session_working_set
        .full_session_ids
        .contains(&"budget-current".to_string()));
    assert!(view.session_working_set.excluded.token_budget >= 1);
    assert!(!view
        .session_working_set
        .metadata_only_session_ids
        .is_empty());
    let metadata_only = view
        .session_working_set
        .metadata_only_session_ids
        .iter()
        .cloned()
        .collect::<HashSet<_>>();
    assert!(view
        .observations
        .iter()
        .any(|observation| observation.session_id.as_deref() == Some("budget-current")));
    assert!(view.observations.iter().all(|observation| observation
        .session_id
        .as_ref()
        .is_none_or(|session_id| !metadata_only.contains(session_id))));
}

#[test]
fn create_derive_revise_and_retire_are_transactional() {
    let state = MindState::default();
    let tx = parse_transaction(
        r#"(context-tx
            (base-version 0)
            (reason "将原始约束提炼为受保护 frame")
            (derive objective (from event:1) (goal "Ship v1"))
            (protect objective)
            (create scratch (hypothesis "mailbox"))
            (revise scratch (hypothesis "single writer mailbox"))
            (retire event:1))"#,
    )
    .unwrap();
    let (next, changes) =
        apply_parsed_transaction(&state, &tx, &observations(&["event:1"])).unwrap();

    assert_eq!(next.version, 1);
    assert_eq!(next.frames.len(), 2);
    assert!(next.protected.contains("objective"));
    assert!(next.retired.contains("event:1"));
    assert_eq!(next.frames[1].revision, 2);
    assert_eq!(changes.len(), 5);
}

#[test]
fn failed_operation_rolls_back_whole_transaction() {
    let state = MindState::default();
    let tx = parse_transaction(
        r#"(context-tx
            (base-version 0)
            (reason "测试事务整体回滚")
            (create objective (goal "A"))
            (retire missing-id))"#,
    )
    .unwrap();

    let result = apply_parsed_transaction(&state, &tx, &HashSet::new());
    assert!(result.is_err());
    assert_eq!(state, MindState::default());
}

#[test]
fn protected_content_requires_explicit_unprotect() {
    let mut state = MindState::default();
    state.frames.push(ContextFrame {
        id: "constraint".to_string(),
        body: "(constraint keep-me)".to_string(),
        sources: Vec::new(),
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 1,
        updated_version: 1,
    });
    state.version = 1;
    state.protected.insert("constraint".to_string());

    let rejected = parse_transaction(
        "(context-tx (base-version 1) (reason \"attempt retire\") (retire constraint))",
    )
    .unwrap();
    assert!(apply_parsed_transaction(&state, &rejected, &HashSet::new()).is_err());

    let accepted = parse_transaction(
        "(context-tx (base-version 1) (reason \"constraint obsolete\") (unprotect constraint) (retire constraint))",
    )
    .unwrap();
    let (next, _) = apply_parsed_transaction(&state, &accepted, &HashSet::new()).unwrap();
    assert!(next.retired.contains("constraint"));
}

#[test]
fn retiring_frame_repeat_revise_restore_and_protect_are_fenced() {
    let create =
        parse_transaction("(context-tx (base-version 0) (create memory (fact detailed)))").unwrap();
    let (state, _) = apply_parsed_transaction_with_policy(
        &MindState::default(),
        &create,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(10, 8),
    )
    .unwrap();
    let retire =
        parse_transaction("(context-tx (base-version 1) (reason organize) (retire memory))")
            .unwrap();
    let (state, _) = apply_parsed_transaction_with_policy(
        &state,
        &retire,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(10, 8),
    )
    .unwrap();
    assert_eq!(state.retiring["memory"].eligible_at_tick, 18);

    let repeated =
        parse_transaction("(context-tx (base-version 2) (reason still-organize) (retire memory))")
            .unwrap();
    let (state, changes) = apply_parsed_transaction_with_policy(
        &state,
        &repeated,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(15, 8),
    )
    .unwrap();
    assert_eq!(state.retiring["memory"].eligible_at_tick, 18);
    assert!(changes
        .iter()
        .any(|change| change.operation == "retire-frame-existing"));

    let revise =
        parse_transaction("(context-tx (base-version 3) (revise memory (fact compact)))").unwrap();
    let (state, _) = apply_parsed_transaction_with_policy(
        &state,
        &revise,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(15, 8),
    )
    .unwrap();
    assert!(!state.retiring.contains_key("memory"));
    assert_eq!(state.frames[0].revision, 2);

    let retire_again =
        parse_transaction("(context-tx (base-version 4) (reason reconsider) (retire memory))")
            .unwrap();
    let (state, _) = apply_parsed_transaction_with_policy(
        &state,
        &retire_again,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(20, 8),
    )
    .unwrap();
    let restore = parse_transaction("(context-tx (base-version 5) (restore memory))").unwrap();
    let (state, _) = apply_parsed_transaction_with_policy(
        &state,
        &restore,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(20, 8),
    )
    .unwrap();
    assert!(!state.retiring.contains_key("memory"));

    let retire_once_more =
        parse_transaction("(context-tx (base-version 6) (reason final-check) (retire memory))")
            .unwrap();
    let (state, _) = apply_parsed_transaction_with_policy(
        &state,
        &retire_once_more,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(30, 8),
    )
    .unwrap();
    let protect = parse_transaction("(context-tx (base-version 7) (protect memory))").unwrap();
    let (state, _) = apply_parsed_transaction_with_policy(
        &state,
        &protect,
        &HashSet::new(),
        FrameRetirementPolicy::cognitive(30, 8),
    )
    .unwrap();
    assert!(!state.retiring.contains_key("memory"));
    assert!(state.protected.contains("memory"));
}

#[test]
fn stale_base_version_is_rejected() {
    let state = MindState {
        version: 4,
        ..Default::default()
    };
    let tx = parse_transaction("(context-tx (base-version 3) (create x (note y)))").unwrap();
    let error = apply_parsed_transaction(&state, &tx, &HashSet::new()).unwrap_err();
    assert!(error.contains("version conflict"));
}

#[test]
fn stale_create_is_rebased_onto_latest_mind_version() {
    let state = MindState {
        version: 4,
        frames: vec![ContextFrame {
            id: "concurrent-frame".to_string(),
            body: "(fact concurrent)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 4,
            updated_version: 4,
        }],
        ..Default::default()
    };
    let mut tx =
        parse_transaction("(context-tx (base-version 3) (create mine (fact independent)))")
            .unwrap();

    rebase_stale_context_transaction(&state, &mut tx).unwrap();
    assert_eq!(tx.base_version, 4);
    let (next, _) = apply_parsed_transaction(&state, &tx, &HashSet::new()).unwrap();
    assert_eq!(next.version, 5);
    assert!(next.frames.iter().any(|frame| frame.id == "mine"));
}

struct CountingContextStore {
    inner: Arc<SqliteStore>,
    full_state_reads: AtomicUsize,
    head_reads: AtomicUsize,
    frame_graph_reads: AtomicUsize,
}

impl CountingContextStore {
    fn new(inner: Arc<SqliteStore>) -> Self {
        Self {
            inner,
            full_state_reads: AtomicUsize::new(0),
            head_reads: AtomicUsize::new(0),
            frame_graph_reads: AtomicUsize::new(0),
        }
    }
}

#[async_trait::async_trait]
impl crate::memory::ContextStore for CountingContextStore {
    async fn get_context_state(
        &self,
        context_id: &str,
    ) -> Result<Option<crate::context_store::ContextStateRecord>, DynError> {
        self.full_state_reads.fetch_add(1, Ordering::SeqCst);
        self.inner.get_context_state(context_id).await
    }

    async fn get_context_state_head(
        &self,
        context_id: &str,
    ) -> Result<Option<crate::context_store::ContextStateHead>, DynError> {
        self.head_reads.fetch_add(1, Ordering::SeqCst);
        self.inner.get_context_state_head(context_id).await
    }

    async fn get_context_frame_graph(
        &self,
        context_id: &str,
    ) -> Result<Option<crate::context_store::ContextFrameGraphRecord>, DynError> {
        self.frame_graph_reads.fetch_add(1, Ordering::SeqCst);
        self.inner.get_context_frame_graph(context_id).await
    }

    async fn list_context_state_summaries(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<crate::memory::ContextStateSummary>, DynError> {
        self.inner.list_context_state_summaries(context_ids).await
    }

    async fn get_latest_context_snapshot(
        &self,
        context_id: &str,
    ) -> Result<Option<MindSnapshotRecord>, DynError> {
        self.inner.get_latest_context_snapshot(context_id).await
    }

    async fn initialize_context_state(
        &self,
        context_id: &str,
        state: &MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<crate::context_store::ContextStateRecord, DynError> {
        self.inner
            .initialize_context_state(
                context_id,
                state,
                commitment,
                head_event_id,
                recall_documents,
            )
            .await
    }

    async fn commit_context_mutation_transaction(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: &crate::context_store::ContextMutationPlan,
        next_state: &MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, DynError> {
        self.inner
            .commit_context_mutation_transaction(
                event,
                attention_updates,
                session_projection,
                mutation_plan,
                next_state,
                next_commitment,
                recall_documents,
            )
            .await
    }

    async fn commit_context_seed_transaction(
        &self,
        event: &Event,
        target_context_id: &str,
        source_context_id: &str,
        source_version: u64,
        source_state_hash: &str,
        projection_kind: &str,
        next_state: &MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, DynError> {
        self.inner
            .commit_context_seed_transaction(
                event,
                target_context_id,
                source_context_id,
                source_version,
                source_state_hash,
                projection_kind,
                next_state,
                next_commitment,
                recall_documents,
            )
            .await
    }
}

#[tokio::test]
async fn shared_worker_mind_and_frame_recall_fence_hits_cache_and_refreshes_after_peer_commit() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("shared-head-fence.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "shared-head-context".to_string(),
            agent_id: "shared-head-agent".to_string(),
            title: "Shared Head Fence".to_string(),
        })
        .await
        .unwrap();

    let writer = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
    .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases);
    writer
        .apply_context_transaction(
            "shared-head-context",
            "sess-a",
            "(context-tx (base-version 0) (create root-frame (title \"初始认知\")))",
        )
        .await
        .unwrap();

    for mode in [
        WorkerCoordinationMode::SharedHostLeases,
        WorkerCoordinationMode::SharedLeases,
    ] {
        let counting_store = Arc::new(CountingContextStore::new(Arc::clone(&store)));
        let reader = ContextEngine::new(
            Arc::clone(&store) as Arc<dyn EventStore>,
            OrchestratorConfig::default(),
        )
        .with_context_store(Arc::clone(&counting_store) as Arc<dyn crate::memory::ContextStore>)
        .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
        .with_worker_coordination_mode(mode);

        // A cold load reads the full state once and caches it.
        let first = reader
            .load_current_mind_arc("shared-head-context", None)
            .await
            .unwrap();
        assert_eq!(counting_store.full_state_reads.load(Ordering::SeqCst), 1);

        // A warm hit checks only the head row and returns the same Arc.
        let second = reader
            .load_current_mind_arc("shared-head-context", None)
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(counting_store.full_state_reads.load(Ordering::SeqCst), 1);
        assert_eq!(counting_store.head_reads.load(Ordering::SeqCst), 1);

        // Warm recall also reuses the Arc without reading the full state or frame graph.
        let page = reader
            .recall_frame_graph(FrameRecallRequest {
                context_id: "shared-head-context".to_string(),
                frame_id: "root-frame".to_string(),
                depth: 1,
                direction: FrameRecallDirection::Both,
                include_bodies: true,
                include_events: false,
                frames_only: true,
                max_nodes: 16,
                cursor: None,
                view_manifest: None,
            })
            .await
            .unwrap();
        assert_eq!(page.mind_version, first.version);
        assert_eq!(counting_store.full_state_reads.load(Ordering::SeqCst), 1);
        assert_eq!(counting_store.frame_graph_reads.load(Ordering::SeqCst), 0);
        assert_eq!(counting_store.head_reads.load(Ordering::SeqCst), 2);
    }

    // A commit by another worker must invalidate the cached head and expose the latest frame.
    let counting_store = Arc::new(CountingContextStore::new(Arc::clone(&store)));
    let reader = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&counting_store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
    .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases);
    let _warm = reader
        .load_current_mind_arc("shared-head-context", None)
        .await
        .unwrap();
    assert_eq!(counting_store.full_state_reads.load(Ordering::SeqCst), 1);

    let peer_base = writer.mind_version("shared-head-context").await.unwrap();
    let peer_frame_id = format!("peer-frame-v{}", peer_base + 1);
    writer
        .apply_context_transaction(
            "shared-head-context",
            "sess-b",
            &format!(
                "(context-tx (base-version {peer_base}) (derive {peer_frame_id} (from root-frame) (title \"同级提交\")))"
            ),
        )
        .await
        .unwrap();

    // A changed hash or revision triggers get_context_frame_graph without a full state read.
    let recalled = reader
        .recall_frame_graph(FrameRecallRequest {
            context_id: "shared-head-context".to_string(),
            frame_id: peer_frame_id.clone(),
            depth: 1,
            direction: FrameRecallDirection::Both,
            include_bodies: true,
            include_events: false,
            frames_only: true,
            max_nodes: 16,
            cursor: None,
            view_manifest: None,
        })
        .await
        .unwrap();
    assert_eq!(recalled.mind_version, peer_base + 1);
    assert_eq!(recalled.root_frame_id, peer_frame_id);
    assert_eq!(counting_store.full_state_reads.load(Ordering::SeqCst), 1);
    assert_eq!(counting_store.frame_graph_reads.load(Ordering::SeqCst), 1);

    // load_current_mind_arc must also detect the new version and refresh the cached Arc.
    let refreshed = reader
        .load_current_mind_arc("shared-head-context", None)
        .await
        .unwrap();
    assert_eq!(refreshed.version, peer_base + 1);
    assert!(refreshed
        .frames
        .iter()
        .any(|frame| frame.id == peer_frame_id));
    assert_eq!(counting_store.full_state_reads.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn compact_frame_graph_matches_full_mind_and_fails_closed_on_tampering() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("compact-frame-graph.db");
    let store = Arc::new(SqliteStore::new(db_path.to_str().unwrap()).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "compact-graph-ctx".to_string(),
            agent_id: "compact-graph-agent".to_string(),
            title: "Compact Graph".to_string(),
        })
        .await
        .unwrap();
    let mut obs = Event::new(
        "obs-retired-1".to_string(),
        "User-API".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::from_iter([
            (
                "context_id".to_string(),
                serde_json::json!("compact-graph-ctx"),
            ),
            ("session_id".to_string(), serde_json::json!("sess-1")),
            ("text".to_string(), serde_json::json!("observation source")),
        ]),
    );
    obs.sequence = Some(1);
    store.append(obs).await.unwrap();

    let mut zero_cooling_config = OrchestratorConfig::default();
    zero_cooling_config.frame_retirement.cooling_ticks = 0;
    let zero_cooling_writer = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        zero_cooling_config,
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
    .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases);
    let writer = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
    .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases);
    writer
        .apply_context_transaction(
            "compact-graph-ctx",
            "sess-1",
            "(context-tx (base-version 0) (derive f-retired (from obs-retired-1) (title \"已沉淀\")) (create f-retiring (title \"待沉淀\")) (create f-active (title \"核心\")) (relate f-retired informs f-active))",
        )
        .await
        .unwrap();
    zero_cooling_writer
        .apply_context_transaction(
            "compact-graph-ctx",
            "sess-1",
            "(context-tx (base-version 1) (retire obs-retired-1 f-retired) (reason \"retire immediately\"))",
        )
        .await
        .unwrap();
    let mid = zero_cooling_writer
        .load_current_mind("compact-graph-ctx", None)
        .await
        .unwrap();
    let ret = mid
        .retiring
        .get("f-retired")
        .expect("f-retired should be retiring");
    let finalize_tx = format!(
        "(context-tx (base-version 2) (reason \"finalize retired frame\") (finalize-retirement f-retired {} {} {}))",
        ret.generation, ret.requested_frame_revision, ret.eligible_at_tick
    );
    zero_cooling_writer
        .apply_context_transaction_authorized(
            "compact-graph-ctx",
            "sess-1",
            &finalize_tx,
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
        .unwrap();
    writer
        .apply_context_transaction(
            "compact-graph-ctx",
            "sess-1",
            "(context-tx (base-version 3) (retire f-retiring) (reason \"windowed retiring\") (checkpoint cp-1))",
        )
        .await
        .unwrap();

    // Both IDs are retired, but retired_frame_ids must include only the frame, not the event.
    let graph = store
        .get_context_frame_graph("compact-graph-ctx")
        .await
        .unwrap()
        .expect("compact frame graph should exist");
    assert_eq!(graph.frames.len(), 3);
    assert!(graph.retired_frame_ids.contains("f-retired"));
    assert!(!graph.retired_frame_ids.contains("obs-retired-1"));
    assert!(graph.retiring.contains_key("f-retiring"));

    // The cold Compact and warm Mind paths must produce identical results.
    let cold_engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
    .with_worker_coordination_mode(WorkerCoordinationMode::SharedHostLeases);
    let request = FrameRecallRequest {
        context_id: "compact-graph-ctx".to_string(),
        frame_id: "f-active".to_string(),
        depth: 2,
        direction: FrameRecallDirection::Both,
        include_bodies: true,
        include_events: false,
        frames_only: true,
        max_nodes: 32,
        cursor: None,
        view_manifest: None,
    };
    let cold_page = cold_engine
        .recall_frame_graph(request.clone())
        .await
        .unwrap();
    let _warm_mind = writer
        .load_current_mind_arc("compact-graph-ctx", None)
        .await
        .unwrap();
    let hot_page = writer.recall_frame_graph(request).await.unwrap();
    assert_eq!(cold_page, hot_page);

    // Compact reads must fail closed if a frame body changes without a matching content hash.
    let pool = sqlx::SqlitePool::connect(db_path.to_str().unwrap())
        .await
        .unwrap();
    sqlx::query(
        "UPDATE contextdb_nodes SET body_sexpr = '(frame (id f-active) (body tampered))' WHERE context_id = ? AND parent_id = 'morphz/frames' AND node_id LIKE 'morphz/frame/%'",
    )
    .bind("compact-graph-ctx")
    .execute(&pool)
    .await
    .unwrap();
    let err = store
        .get_context_frame_graph("compact-graph-ctx")
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("content hash is invalid"));
}

#[tokio::test]
async fn frame_recall_frames_only_skips_event_queries_and_batches_events() {
    let tmp = TempDir::new().unwrap();
    let inner = Arc::new(
        SqliteStore::new(tmp.path().join("frames-only.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    inner
        .create_test_context(NewCognitiveContext {
            id: "frames-only-ctx".to_string(),
            agent_id: "frames-only-agent".to_string(),
            title: "Frames Only".to_string(),
        })
        .await
        .unwrap();
    for id in ["ev-1", "ev-2", "ev-3"] {
        inner
            .append(Event::new(
                id.to_string(),
                "User-API".to_string(),
                crate::event::TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                serde_json::Map::from_iter([
                    (
                        "context_id".to_string(),
                        serde_json::json!("frames-only-ctx"),
                    ),
                    ("session_id".to_string(), serde_json::json!("sess-1")),
                    (
                        "text".to_string(),
                        serde_json::json!(format!("text for {id}")),
                    ),
                ]),
            ))
            .await
            .unwrap();
    }

    let setup_engine = ContextEngine::new(
        Arc::clone(&inner) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&inner) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&inner) as Arc<dyn RecallProjectionStore>);
    setup_engine
        .apply_context_transaction(
            "frames-only-ctx",
            "sess-1",
            "(context-tx (base-version 0) (create gp-frame (title \"祖父\")) (derive p-frame (from gp-frame) (title \"父\")) (derive root-frame (from p-frame ev-1 ev-2 ev-3) (title \"根\")))",
        )
        .await
        .unwrap();

    let spy_store = Arc::new(BoundaryQueryStore {
        inner: Arc::clone(&inner),
        queries: AtomicUsize::new(0),
        fail: AtomicBool::new(false),
    });
    let engine = ContextEngine::new(
        Arc::clone(&spy_store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&inner) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&inner) as Arc<dyn RecallProjectionStore>);

    // Frame-only reads preserve sources without querying EventStore or spending the node budget on events.
    spy_store.queries.store(0, Ordering::SeqCst);
    let frames_only_page = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "frames-only-ctx".to_string(),
            frame_id: "root-frame".to_string(),
            depth: 2,
            direction: FrameRecallDirection::Both,
            include_bodies: true,
            include_events: false,
            frames_only: true,
            max_nodes: 3,
            cursor: None,
            view_manifest: None,
        })
        .await
        .unwrap();
    assert_eq!(spy_store.queries.load(Ordering::SeqCst), 0);
    assert_eq!(frames_only_page.nodes.len(), 3);
    assert!(!frames_only_page.truncated);
    assert!(frames_only_page
        .nodes
        .iter()
        .all(|node| matches!(node, FrameRecallNode::Frame { .. })));
    let root_sources = frames_only_page
        .nodes
        .iter()
        .find_map(|node| match node {
            FrameRecallNode::Frame { id, sources, .. } if id == "root-frame" => {
                Some(sources.clone())
            }
            _ => None,
        })
        .unwrap();
    assert_eq!(root_sources, vec!["p-frame", "ev-1", "ev-2", "ev-3"]);

    // A frame-only cursor cannot be reused for a mixed graph.
    let paged = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "frames-only-ctx".to_string(),
            frame_id: "root-frame".to_string(),
            depth: 2,
            direction: FrameRecallDirection::Both,
            include_bodies: true,
            include_events: false,
            frames_only: true,
            max_nodes: 1,
            cursor: None,
            view_manifest: None,
        })
        .await
        .unwrap();
    let mismatch = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "frames-only-ctx".to_string(),
            frame_id: "root-frame".to_string(),
            depth: 2,
            direction: FrameRecallDirection::Both,
            include_bodies: true,
            include_events: false,
            frames_only: false,
            max_nodes: 1,
            cursor: paged.next_cursor,
            view_manifest: None,
        })
        .await
        .unwrap_err()
        .to_string();
    assert!(mismatch.contains("Recall cursor does not match"));

    // A mixed graph loads all three source events in one batched query.
    spy_store.queries.store(0, Ordering::SeqCst);
    let with_events = engine
        .recall_frame_graph(FrameRecallRequest {
            context_id: "frames-only-ctx".to_string(),
            frame_id: "root-frame".to_string(),
            depth: 2,
            direction: FrameRecallDirection::Both,
            include_bodies: true,
            include_events: false,
            frames_only: false,
            max_nodes: 16,
            cursor: None,
            view_manifest: None,
        })
        .await
        .unwrap();
    assert_eq!(spy_store.queries.load(Ordering::SeqCst), 1);
    let event_count = with_events
        .nodes
        .iter()
        .filter(|node| matches!(node, FrameRecallNode::Event { .. }))
        .count();
    assert_eq!(event_count, 3);
}

#[tokio::test]
async fn sqlite_frame_graph_queries_use_primary_and_parent_indexes() {
    use sqlx::Row as _;

    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("eqp-frame-graph.db");
    let _store = SqliteStore::new(db_path.to_str().unwrap()).await.unwrap();
    let pool = sqlx::SqlitePool::connect(db_path.to_str().unwrap())
        .await
        .unwrap();

    let head_plan = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT context_id, revision, state_hash, head_event_id, updated_at FROM contextdb_runtime_heads WHERE context_id = ?",
    )
    .bind("ctx-1")
    .fetch_all(&pool)
    .await
    .unwrap()
    .into_iter()
    .map(|row| row.get::<String, _>("detail"))
    .collect::<Vec<_>>();
    assert!(
        head_plan
            .iter()
            .any(|detail| detail.contains("SEARCH contextdb_runtime_heads USING")),
        "head lookup must use primary index: {head_plan:?}"
    );

    let nodes_plan = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT node_id, parent_id, body_sexpr, content_hash FROM contextdb_nodes WHERE context_id = ? AND parent_id IN (?, ?, ?) ORDER BY parent_id, order_key, node_id",
    )
    .bind("ctx-1")
    .bind("morphz/frames")
    .bind("morphz/relations")
    .bind("morphz/retiring")
    .fetch_all(&pool)
    .await
    .unwrap()
    .into_iter()
    .map(|row| row.get::<String, _>("detail"))
    .collect::<Vec<_>>();
    assert!(
        nodes_plan.iter().any(|detail| detail
            .contains("SEARCH contextdb_nodes USING INDEX idx_contextdb_nodes_parent")),
        "frame graph query must use idx_contextdb_nodes_parent: {nodes_plan:?}"
    );

    let retired_plan = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT node_id, body_sexpr, content_hash FROM contextdb_nodes WHERE context_id = ? AND parent_id = ? AND node_id IN (SELECT value FROM json_each(?))",
    )
    .bind("ctx-1")
    .bind("morphz/retired")
    .bind("[\"morphz/retired/a\"]")
    .fetch_all(&pool)
    .await
    .unwrap()
    .into_iter()
    .map(|row| row.get::<String, _>("detail"))
    .collect::<Vec<_>>();
    assert!(
        retired_plan
            .iter()
            .any(|detail| detail.contains("SEARCH contextdb_nodes USING")),
        "retired frame point lookup must use primary index: {retired_plan:?}"
    );
}

#[tokio::test]
async fn dialogue_interrupted_is_retained_in_recall_index_and_chronological_search() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("recall-interrupted.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let context_id = "ctx-interrupted-recall";
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.to_string(),
            agent_id: "agent-1".to_string(),
            title: "Interrupted Recall".to_string(),
        })
        .await
        .unwrap();
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
    .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>);

    let non_empty = Event::new(
        "interrupted_reply_user-1".to_string(),
        "Runtime".to_string(),
        "runtime_control".to_string(),
        "runtime/dialogue_interrupted".to_string(),
        serde_json::json!({
            "context_id": context_id,
            "session_id": "sess-1",
            "root_turn_id": "root-1",
            "text": "SYNTHETIC_INTERRUPTED_RECALL_SNIPPET 关键线索",
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let empty_text = Event::new(
        "interrupted_reply_user-2".to_string(),
        "Runtime".to_string(),
        "runtime_control".to_string(),
        "runtime/dialogue_interrupted".to_string(),
        serde_json::json!({
            "context_id": context_id,
            "session_id": "sess-1",
            "root_turn_id": "root-2",
            "text": "   ",
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert!(crate::memory::event_has_recall_value(&non_empty));
    assert!(!crate::memory::event_has_recall_value(&empty_text));

    store.append(non_empty.clone()).await.unwrap();
    store.append(empty_text.clone()).await.unwrap();
    let batch = store
        .project_recall_outbox_batch("worker-test", 16)
        .await
        .unwrap();
    assert!(batch.projected >= 1);

    let chronological = ContextRecallService::search_recall(
        &engine,
        RecallSearchRequest {
            context_id: context_id.to_string(),
            query: String::new(),
            start_time: Some(Utc::now() - chrono::Duration::hours(1)),
            end_time: Some(Utc::now() + chrono::Duration::hours(1)),
            limit: 10,
            cursor: None,
            view_manifest: None,
        },
    )
    .await
    .unwrap();
    assert!(chronological
        .matches
        .iter()
        .any(|hit| hit.document_id == non_empty.id));
    assert!(!chronological
        .matches
        .iter()
        .any(|hit| hit.document_id == empty_text.id));

    let lexical = ContextRecallService::search_recall(
        &engine,
        RecallSearchRequest {
            context_id: context_id.to_string(),
            query: "SYNTHETIC_INTERRUPTED_RECALL_SNIPPET".to_string(),
            start_time: None,
            end_time: None,
            limit: 10,
            cursor: None,
            view_manifest: None,
        },
    )
    .await
    .unwrap();
    assert!(lexical
        .matches
        .iter()
        .any(|hit| hit.document_id == non_empty.id));

    engine.rebuild_recall_index(context_id).await.unwrap();
    let rebuilt_lexical = ContextRecallService::search_recall(
        &engine,
        RecallSearchRequest {
            context_id: context_id.to_string(),
            query: "关键线索".to_string(),
            start_time: None,
            end_time: None,
            limit: 10,
            cursor: None,
            view_manifest: None,
        },
    )
    .await
    .unwrap();
    assert!(rebuilt_lexical
        .matches
        .iter()
        .any(|hit| hit.document_id == non_empty.id));
}

#[tokio::test]
async fn historical_text_pages_survive_appends_and_calibration_without_hiding_live_inputs() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("history.sqlite").to_str().unwrap())
            .await
            .unwrap(),
    );
    for i in 0..10 {
        store.append(Event::new(format!("u{i}"), "User".into(), TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(), serde_json::from_value(json!({"session_id":"s","text":format!("entry-{i} {} end-{i}", "x".repeat(4000))})).unwrap())).await.unwrap();
    }
    let engine =
        ContextEngine::new(store.clone(), OrchestratorConfig::default()).with_typed_chat(true);
    let mut view = engine
        .build_context_encoding("s", "s", &HashSet::new())
        .await
        .unwrap();
    view.activation=Some(serde_json::from_value(json!({
        "activation_id":"a","session_id":"s","root_turn_id":"u9","root_event_id":"u9",
        "thread_kind":"dialogue_turn","root_kind":"chat/user_message","root_preview":"current",
        "trigger_event_id":"u8","trigger_kind":"chat/user_message","trigger_preview":"interrupt",
        "signal_batch":[{"event_id":"u7","kind":"chat/user_message","sequence":8}],
        "supervisor_kind":"runtime"
    })).unwrap());
    view.observations[0].protected = true;
    view.observations[1].retrievable = false;
    // Exercise the real budget resolver and both sides of each boundary.
    // Calibration may retain a page within a task but capacity changes must
    // invalidate it even if all eligible observations are still present.
    let mut previous = None;
    for (hard, warning, critical) in [
        (262_144, 209_716, 229_376),
        (524_288, 419_431, 458_752),
        (1_048_576, 838_861, 917_504),
    ] {
        let scaled = ContextEngine::new(
            store.clone(),
            OrchestratorConfig {
                context_hard_token_limit: hard,
                ..Default::default()
            },
        )
        .with_typed_chat(true);
        let (config, budget) = scaled.effective_budget_config("s", None).await.unwrap();
        assert_eq!(budget.effective_hard_token_limit, hard);
        assert_eq!(budget.soft_token_limit, warning);
        assert_eq!(budget.critical_token_limit, critical);
        let at = |n| pressure_for(n, 0, view.observations.len(), &config);
        assert_eq!(at(warning - 1).level, "notice");
        assert_eq!(at(warning).level, "warning");
        let mut fresh = view.clone();
        fresh.pressure = at(critical - 1);
        assert_eq!(fresh.pressure.level, "warning");
        assert!(!scaled.fit_measured_user_text(&mut fresh));
        fresh.pressure = at(critical);
        assert_eq!(fresh.pressure.level, "critical");
        assert!(scaled.fit_measured_user_text(&mut fresh));
        let page = fresh.user_text_page().unwrap();
        let mut cooled = view.clone();
        cooled.pressure = at(warning - 1);
        if let Some(old) = previous {
            assert!(!cooled.retain_user_text_page(old));
        }
        assert!(cooled.retain_user_text_page(page));
        assert_eq!(cooled.user_text_page(), Some(page));
        previous = Some(page);
    }

    view.pressure.hard_limit = 20_000;
    view.pressure.maintenance_reserve = 3000;
    view.pressure.soft_limit = 14_500;
    view.pressure.estimated_tokens = 17_000;
    let paged = |v: &ContextView| {
        v.observations
            .iter()
            .filter(|r| r.truncated)
            .map(|r| r.id.clone())
            .collect::<Vec<_>>()
    };
    let mut first = view.clone();
    assert!(engine.fit_measured_user_text(&mut first));
    assert_eq!(paged(&first), ["u2", "u3"]);
    let hint = first.user_text_page().unwrap();
    let restored = serde_json::from_value(serde_json::to_value(hint).unwrap()).unwrap();
    let mut next = view.clone();
    next.pressure.estimated_tokens += 500;
    let mut larger = next.observations[4].clone();
    larger.sequence = 99;
    larger.id = "later".into();
    let text = "later".repeat(4000);
    larger.io_message = Some(crate::session_io::Message::chat(text.clone()));
    larger.preview = text;
    next.observations.push(larger);
    assert!(engine.fit_measured_user_text(&mut next));
    assert_eq!(next.user_text_page(), Some(hint));
    assert_eq!(paged(&next), paged(&first));
    let mut warm = view.clone();
    warm.pressure.estimated_tokens = 15_000;
    assert!(!engine.fit_measured_user_text(&mut warm));
    let mut matched = warm.clone();
    assert!(matched.retain_user_text_page(restored));
    engine.rerender_context_view(&mut matched);
    assert_eq!(paged(&matched), paged(&first));
    assert!(matched.sexpr.contains("(complete false)") && matched.sexpr.contains("recall"));
    assert!(!matched.sexpr.contains("end-2") && matched.sexpr.contains("end-9"));
    let resident = ContextViewManifest::from_view(&matched, []).resident_event_ids;
    assert!(!resident.iter().any(|id| id == "u2") && resident.iter().any(|id| id == "u9"));
    // Calibration, not a content change, moved the same request below
    // the soft limit. Preserve existing references, including on restart.
    let mut cool = warm.clone();
    cool.pressure.estimated_tokens = 14_499;
    cool.pressure.level = "notice".into();
    let mut continuation = cool.clone();
    assert!(continuation.retain_user_text_page(restored));
    assert_eq!(paged(&continuation), paged(&first));
    assert_eq!(continuation.user_text_page(), Some(hint));
    let mut legacy = serde_json::to_value(hint).unwrap();
    legacy.as_object_mut().unwrap().remove("task");
    let legacy = serde_json::from_value(legacy).unwrap();
    assert!(!cool.clone().retain_user_text_page(legacy));
    assert!(warm.clone().retain_user_text_page(legacy));
    for change in 0..10 {
        let mut stale = warm.clone();
        match change {
            0 => stale.observations[2].protected = true,
            1 => stale.observations[3].retrievable = false,
            2 => stale.observations[2].id = "other".into(),
            3 => stale.active_session_id = "other".into(),
            4 => stale.activation.as_mut().unwrap().trigger_event_id = "u2".into(),
            5 => stale.activation.as_mut().unwrap().thread_id = Some("other".into()),
            6 => stale.pressure.hard_limit *= 2,
            7 => stale.activation.as_mut().unwrap().root_turn_id = "different".into(),
            8 => stale.active_principal_id = Some("someone".into()),
            _ => {
                stale.observations.remove(2);
            }
        }
        assert!(!stale.retain_user_text_page(hint), "{change}");
        stale.pressure.estimated_tokens = cool.pressure.estimated_tokens;
        assert!(!stale.retain_user_text_page(hint), "below warning {change}");
        assert!(paged(&stale).is_empty(), "{change}");
    }
    // A shrinking page estimate or a partial local fit must not restore
    // old text on the very request that crosses the critical threshold.
    let mut critical = view.clone();
    critical.observations[2] = first.observations[2].clone();
    assert!(critical.retain_user_text_page(hint));
    assert_eq!(paged(&critical), paged(&first));
    assert!(!critical.retain_user_text_page(hint));
    critical.pressure.estimated_tokens = 18_200;
    assert!(engine.fit_measured_user_text(&mut critical));
    assert!(paged(&critical).len() > paged(&first).len());
    assert!(critical.observations[7..].iter().all(|r| !r.truncated));

    // The user and task can progress without changing any already paged
    // evidence from a different, still authorized, full source Session.
    let mut peer = first.clone();
    peer.active_principal_id = Some("reader".into());
    peer.activation.as_mut().unwrap().principal_id = peer.active_principal_id.clone();
    peer.session_working_set
        .full_session_ids
        .push("peer".into());
    for row in &mut peer.observations[2..4] {
        row.session_id = Some("peer".into());
        row.principal_id = Some("owner".into());
    }
    let shared = peer.user_text_page().unwrap();
    let mut later = warm.clone();
    later.active_principal_id = peer.active_principal_id.clone();
    later.activation.as_mut().unwrap().principal_id = later.active_principal_id.clone();
    later.session_working_set = peer.session_working_set.clone();
    for row in &mut later.observations[2..4] {
        row.session_id = Some("peer".into());
        row.principal_id = Some("owner".into());
    }
    let mut same_task = later.clone();
    same_task.pressure.estimated_tokens = cool.pressure.estimated_tokens;
    assert!(same_task.retain_user_text_page(shared));
    assert_eq!(paged(&same_task), paged(&peer));
    let focus = later.activation.as_mut().unwrap();
    focus.root_turn_id = "next-turn".into();
    focus.thread_id = Some("new-thread".into());
    focus.root_event_id = "u8".into();
    for changed in 0..7 {
        let mut stale = later.clone();
        match changed {
            0 => stale.active_principal_id = Some("other".into()),
            1 => stale.session_working_set.full_session_ids.clear(),
            2 => stale.observations[2].session_id = Some("other".into()),
            3 => stale.observations[2].principal_id = Some("other".into()),
            4 => stale.activation.as_mut().unwrap().root_event_id = "u2".into(),
            5 => stale.activation.as_mut().unwrap().objective_id = Some("scheduled".into()),
            _ => stale.pressure.estimated_tokens = 14_499,
        }
        assert!(!stale.retain_user_text_page(shared));
        assert!(paged(&stale).is_empty());
    }
    assert!(later.retain_user_text_page(shared));
    assert_eq!(paged(&later), paged(&peer));
    assert!(!later.observations[8].truncated);
    view.pressure.estimated_tokens = 21_000;
    assert!(engine.fit_measured_user_text(&mut view));
    assert!(view.observations[7..].iter().all(|r| !r.truncated));
}

#[tokio::test]
async fn local_overestimate_rechecks_only_live_plain_text_before_delta_admission() {
    use crate::llm::{PromptTokenAccuracy, PromptTokenCount};
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("active-text.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let body = format!("{}CURRENT-INPUT{}", "a".repeat(940), "b".repeat(933));
    assert_eq!(body.len(), 1886);
    for (id, text) in [("past", "old".repeat(1300)), ("root", body.clone())] {
        store
            .append(Event::new(
                id.into(),
                "User".into(),
                TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                serde_json::from_value(json!({"text":text,"session_id":"s"})).unwrap(),
            ))
            .await
            .unwrap();
    }
    let engine = ContextEngine::new(store, OrchestratorConfig::default()).with_typed_chat(true);
    let mut view = engine
        .build_context_encoding("s", "s", &HashSet::new())
        .await
        .unwrap();
    view.activation = Some(
        serde_json::from_value(json!({
            "activation_id":"a", "session_id":"s", "root_turn_id":"root", "root_event_id":"root",
            "thread_kind":"dialogue_turn", "root_kind":"chat/user_message",
            "root_preview":preview_text(&body,1200).0, "trigger_event_id":"tool",
            "trigger_kind":"tool/output", "trigger_preview":"new evidence", "signal_batch":[],
            "supervisor_kind":"runtime"
        }))
        .unwrap(),
    );
    view.pressure.hard_limit = 262_144;
    view.pressure.soft_limit = 209_715;
    view.pressure.maintenance_reserve = 32_768;
    view.pressure.estimated_tokens = 240_000;
    assert!(engine.fit_measured_user_text(&mut view));
    assert!(view.observations.iter().all(|o| o.truncated));
    let packed = view.sexpr.clone();
    let mut trial = engine.active_text_candidate(&view).unwrap();
    assert!(trial.observations[0].truncated);
    assert!(!trial.observations[1].truncated);
    assert_eq!(trial.observations[1].preview, body);
    assert_eq!(trial.sexpr.matches("CURRENT-INPUT").count(), 1);
    assert_eq!(
        trial.observations[1].reference,
        view.observations[1].reference
    );
    assert!(engine.active_text_candidate(&trial).is_none());
    for (tokens, critical) in [(207_500, false), (229_376, true)] {
        engine
            .apply_prompt_token_count(
                &mut trial,
                &PromptTokenCount {
                    tokens,
                    source: "test".into(),
                    model: "test".into(),
                    accuracy: PromptTokenAccuracy::UsageCalibratedEstimate,
                    base_estimate_tokens: 240_000,
                    calibration_key: None,
                    calibration_shape: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(trial.pressure.level == "critical", critical);
        assert_eq!(view.sexpr, packed);
    }
    for case in 0..8 {
        let mut other = view.clone();
        let row = &mut other.observations[1];
        match case {
            0 => row.retrievable = false,
            1 => row.protected = true,
            2 => row.session_id = Some("elsewhere".into()),
            3 => row.io_limits = Some(Default::default()),
            4 => row.total_chars += 1,
            5 => other.pressure.maintenance_reserve = 100,
            6 => other.activation = None,
            _ => other.observations.pop().map(|_| ()).unwrap(),
        }
        assert!(engine.active_text_candidate(&other).is_none(), "{case}");
    }
}
