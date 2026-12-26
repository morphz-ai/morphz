use super::*;
use crate::memory::sqlite::SqliteStore;
use crate::memory::{
    ActivationStore, DelegationStore, NewAgent, SessionDirectoryStore, ThreadStore, TimerStore,
};
use tempfile::TempDir;

struct NeverCalledClient;

#[tokio::test]
async fn blank_detached_delegation_starts_without_seed_or_historical_observations() {
    let f = Fixture::new().await;
    f.orchestrator
        .context_engine
        .apply_context_transaction(
            "parent-context",
            "parent-session",
            "(context-tx (base-version 0) (create parent-opinion (assessment PRIOR_REVIEW_BIAS)))",
        )
        .await
        .unwrap();
    f.store.append(Event::new(
        "prior-review".into(), "Human".into(), TYPE_USER_MESSAGE.into(), "chat/user_message".into(),
        json!({"context_id":"parent-context", "session_id":"parent-session", "text":"PRIOR_HISTORY_BIAS"})
            .as_object().unwrap().clone(),
    )).await.unwrap();
    let request = Event::new(
        "blank-delegate-request".into(), "Parent-Agent".into(), TYPE_AGENT_CALL.into(), "chat/delegate".into(),
        json!({
            "parent_context_id":"parent-context", "parent_session_id":"parent-session",
            "child_context_id":"blank-child-context", "child_session_id":"blank-child-session",
            "delegation_id":"blank-delegation", "task":"Independently review the supplied manuscript",
            "context_scope":"blank", "mode":"detached"
        }).as_object().unwrap().clone(),
    );
    f.orchestrator.start_delegation(&request).await.unwrap();
    let view = f
        .orchestrator
        .context_engine
        .build_context_encoding(
            "blank-child-context",
            "blank-child-session",
            &HashSet::new(),
        )
        .await
        .unwrap();
    assert!(view.state.frames.is_empty());
    assert!(view.state.relations.is_empty());
    assert!(view.observations.is_empty());
    assert_eq!(view.state.version, 0);
    assert!(
        f.store
            .query(QueryFilter {
                context_id: Some("blank-child-context".into()),
                ..Default::default()
            })
            .await
            .unwrap()
            .is_empty(),
        "blank must not generate a parent Mind seed or import old Events"
    );
    let parent = f
        .orchestrator
        .context_engine
        .build_context_encoding("parent-context", "parent-session", &HashSet::new())
        .await
        .unwrap();
    assert_eq!(parent.state.version, 1);
    assert!(parent
        .state
        .frames
        .iter()
        .any(|frame| frame.id == "parent-opinion"));
    assert!(parent
        .observations
        .iter()
        .any(|observation| observation.preview.contains("PRIOR_HISTORY_BIAS")));
    let delegation = f
        .store
        .get_delegation("blank-delegation")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(delegation.context_scope, "blank");
    assert_eq!(delegation.status, DelegationStatus::Running);
}

#[tokio::test]
async fn unsupported_delegation_scope_does_not_create_or_mutate_child_state() {
    let f = Fixture::new().await;
    let request = Event::new(
        "invalid-delegate-request".into(), "Parent-Agent".into(), TYPE_AGENT_CALL.into(), "chat/delegate".into(),
        json!({
            "parent_context_id":"parent-context", "parent_session_id":"parent-session",
            "child_context_id":"invalid-child-context", "child_session_id":"invalid-child-session",
            "delegation_id":"invalid-delegation", "task":"Review", "context_scope":"unknown", "mode":"detached"
        }).as_object().unwrap().clone(),
    );
    assert!(f
        .orchestrator
        .start_delegation(&request)
        .await
        .unwrap_err()
        .to_string()
        .contains("Unsupported delegate context_scope"));
    assert!(f
        .store
        .get_context("invalid-child-context")
        .await
        .unwrap()
        .is_none());
    assert!(f
        .store
        .get_session("invalid-child-session")
        .await
        .unwrap()
        .is_none());
    assert!(f
        .store
        .get_delegation("invalid-delegation")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn delegation_model_controls_are_persisted_without_changing_parent() {
    let f = Fixture::new().await;
    f.orchestrator
        .context_engine
        .set_evaluation_model_policy("parent-model", ["child-model".into()]);
    f.store
        .update_session(
            "parent-session",
            SessionUpdate {
                model_alias: Some(Some("parent-model".into())),
                reasoning_effort: Some(Some("low".into())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let request = Event::new("model-delegate-request".into(), "Parent-Agent-parent-session".into(),
        TYPE_AGENT_CALL.into(), "chat/delegate".into(), json!({
            "parent_context_id":"parent-context", "parent_session_id":"parent-session",
            "child_context_id":"model-child-context", "child_session_id":"model-child-session",
            "delegation_id":"model-delegation", "task":"Test model controls", "context_scope":"mind_only",
            "mode":"detached", "model_alias":"child-model", "reasoning_effort":"high"
        }).as_object().unwrap().clone());
    f.orchestrator.start_delegation(&request).await.unwrap();
    let child = f
        .store
        .get_session("model-child-session")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(child.model_alias.as_deref(), Some("child-model"));
    assert_eq!(child.reasoning_effort.as_deref(), Some("high"));
    let parent = f
        .store
        .get_session("parent-session")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(parent.model_alias.as_deref(), Some("parent-model"));
    assert_eq!(parent.reasoning_effort.as_deref(), Some("low"));
    let mut rejected = request.clone();
    rejected
        .payload
        .insert("model_alias".into(), json!("not-authorized"));
    rejected
        .payload
        .insert("child_session_id".into(), json!("rejected-child"));
    rejected
        .payload
        .insert("delegation_id".into(), json!("rejected-delegation"));
    assert!(f
        .orchestrator
        .start_delegation(&rejected)
        .await
        .unwrap_err()
        .to_string()
        .contains("not authorized"));
    assert!(f
        .store
        .get_session("rejected-child")
        .await
        .unwrap()
        .is_none());
}

#[async_trait::async_trait]
impl Client for NeverCalledClient {
    async fn create_completion(
        &self,
        _: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<crate::llm::Response, DynError> {
        panic!("delegation result routing must not call a model");
    }
}

struct Fixture {
    _directory: TempDir,
    store: Arc<SqliteStore>,
    orchestrator: Arc<Orchestrator>,
}

impl Fixture {
    async fn new() -> Self {
        let directory = TempDir::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(directory.path().join("delegation.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .ensure_agent(NewAgent {
                id: "agent".into(),
                title: "Agent".into(),
                root_context_id: "parent-context".into(),
            })
            .await
            .unwrap();
        store
            .create_context(NewCognitiveContext {
                id: "parent-context".into(),
                agent_id: "agent".into(),
                title: "Parent".into(),
            })
            .await
            .unwrap();
        store
            .create_session(NewSession {
                id: "parent-session".into(),
                agent_id: "agent".into(),
                context_id: "parent-context".into(),
                parent_session_id: None,
                title: "Parent".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        store
            .create_delegation_scaffold(
                NewCognitiveContext {
                    id: "child-context".into(),
                    agent_id: "agent".into(),
                    title: "Child".into(),
                },
                NewSession {
                    id: "child-session".into(),
                    agent_id: "agent".into(),
                    context_id: "child-context".into(),
                    parent_session_id: None,
                    title: "Child".into(),
                    mount_kind: SessionMountKind::DelegationProjection,
                },
                NewDelegation {
                    id: "delegation_test".into(),
                    agent_id: "agent".into(),
                    parent_context_id: "parent-context".into(),
                    parent_session_id: "parent-session".into(),
                    child_context_id: "child-context".into(),
                    child_session_id: "child-session".into(),
                    initiating_principal_id: None,
                    task: "Fix the bug".into(),
                    success_when: None,
                    context_scope: "mind_only".into(),
                },
            )
            .await
            .unwrap();
        store
            .update_delegation_status("delegation_test", DelegationStatus::Running, None)
            .await
            .unwrap();
        let config = OrchestratorConfig::default();
        let engine = Arc::new(
            ContextEngine::new(store.clone(), config.clone()).with_session_store(store.clone()),
        );
        let orchestrator = Orchestrator::new_test_with_context_engine(
            Arc::new(InMemoryEventBus::new()),
            store.clone(),
            None,
            store.clone(),
            Arc::new(NeverCalledClient),
            Arc::new(Registry::new()),
            config,
            engine,
            Arc::new(TimerEngine::new(store.clone() as Arc<dyn TimerStore>)),
            None,
        )
        .unwrap();
        Self {
            _directory: directory,
            store,
            orchestrator,
        }
    }

    async fn root(&self, id: &str, task: bool) -> Event {
        let mut root = Event::new(
            id.into(),
            if task {
                "System-Delegation"
            } else {
                "Parent-Agent"
            }
            .into(),
            if task {
                TYPE_USER_MESSAGE
            } else {
                TYPE_SESSION_SIGNAL
            }
            .into(),
            if task {
                "chat/user_message"
            } else {
                "chat/session_signal"
            }
            .into(),
            json!({
                "context_id": "child-context", "session_id": "child-session",
                "text": if task { "Fix the bug" } else { "Report progress" }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        if task {
            root.payload.extend(
                json!({"delegation_id": "delegation_test", "return_context_id": "parent-context",
                    "return_session_id": "parent-session"})
                .as_object()
                .unwrap()
                .clone(),
            );
        }
        self.store.append(root.clone()).await.unwrap();
        self.store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: stable_thread_id(id),
                agent_id: "agent".into(),
                context_id: "child-context".into(),
                session_id: "child-session".into(),
                initiating_principal_id: None,
                root_turn_id: id.into(),
                kind: ThreadKind::DialogueTurn,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::runtime("dialogue-router"),
            })
            .await
            .unwrap();
        root
    }

    async fn reply(&self, root: &Event, id: &str, topic: &str, terminal: bool) -> Event {
        let event = Event::new(
            id.into(),
            "Agent-Morphz".into(),
            TYPE_AGENT_CALL.into(),
            topic.into(),
            json!({"context_id": "child-context", "session_id": "child-session",
                "thread_id": stable_thread_id(&root.id), "root_turn_id": root.id,
                "text": id})
            .as_object()
            .unwrap()
            .clone(),
        );
        self.store.append(event.clone()).await.unwrap();
        if terminal {
            let thread = self
                .store
                .get_thread_by_root(&root.id)
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(
                self.store
                    .update_thread(
                        &thread.id,
                        thread.revision,
                        None,
                        Some(ThreadLifecycle::Completed),
                        Some(id),
                        Some(id),
                        None,
                        None,
                    )
                    .await
                    .unwrap(),
                ThreadMutation::Updated(_)
            ));
        }
        event
    }

    async fn activate(&self, root: &Event) {
        let persisted = self
            .store
            .query(QueryFilter {
                event_id: Some(root.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()
            .remove(0);
        self.store
            .ensure_thread_activation(NewThreadActivation {
                id: stable_thread_activation_id(&root.id),
                agent_id: "agent".into(),
                context_id: "child-context".into(),
                session_id: "child-session".into(),
                initiating_principal_id: None,
                trigger_event_id: root.id.clone(),
                trigger_sequence: persisted.sequence.unwrap(),
                trigger_kind: root.event_type.clone(),
                parent_activation_id: None,
                root_turn_id: root.id.clone(),
            })
            .await
            .unwrap();
    }

    async fn delegation(&self) -> crate::memory::DelegationRecord {
        self.store
            .get_delegation("delegation_test")
            .await
            .unwrap()
            .unwrap()
    }

    async fn results(&self) -> Vec<Event> {
        self.store
            .query(QueryFilter {
                session_id: Some("parent-session".into()),
                topic: Some("chat/tool_output".into()),
                ..Default::default()
            })
            .await
            .unwrap()
    }

    async fn recover(&self) {
        self.orchestrator
            .recover_delegation(self.store.as_ref(), self.delegation().await)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn delegation_scaffold_returns_the_committed_receipt_without_an_extra_pool_checkout() {
    let f = Fixture::new().await;
    let writer = SqliteStore::new_with_config(
        f._directory.path().join("delegation.db").to_str().unwrap(),
        &crate::config::SqliteStorageConfig {
            max_connections: 1,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    // Allow this transaction to commit, but reject any subsequent checkout.
    // A lost receipt here strands a queued child: a replay sees an existing
    // scaffold and cannot safely start another copy of the task.
    let pool = writer.pool().clone();
    let mut connection = pool.acquire().await.unwrap();
    connection
        .lock_handle()
        .await
        .unwrap()
        .set_commit_hook(move || {
            drop(pool.close());
            true
        });
    drop(connection);
    let receipt = writer
        .create_delegation_scaffold(
            NewCognitiveContext {
                id: "next-context".into(),
                agent_id: "agent".into(),
                title: "Next".into(),
            },
            NewSession {
                id: "next-session".into(),
                agent_id: "agent".into(),
                context_id: "next-context".into(),
                parent_session_id: None,
                title: "Next".into(),
                mount_kind: SessionMountKind::DelegationProjection,
            },
            NewDelegation {
                id: "delegation_next".into(),
                agent_id: "agent".into(),
                parent_context_id: "parent-context".into(),
                parent_session_id: "parent-session".into(),
                child_context_id: "next-context".into(),
                child_session_id: "next-session".into(),
                initiating_principal_id: None,
                task: "Next task".into(),
                success_when: None,
                context_scope: "blank".into(),
            },
        )
        .await;
    assert!(writer.pool().is_closed());
    let stored = f
        .store
        .get_delegation("delegation_next")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, DelegationStatus::Queued);
    let receipt = receipt.expect("a committed scaffold must return its own receipt");
    assert_eq!(receipt.id, stored.id);
    assert_eq!(receipt.status, stored.status);
    assert_eq!(receipt.created_at, stored.created_at);
}

async fn attached_parent(
    f: &Fixture,
    supersede: bool,
) -> (ThreadRecord, ThreadActivationRecord, Event) {
    let delegation = f.delegation().await;
    let parent = f
        .store
        .ensure_thread(NewThread {
            id: "parent-thread".into(),
            root_turn_id: "parent-root".into(),
            agent_id: delegation.agent_id.clone(),
            context_id: delegation.parent_context_id.clone(),
            session_id: delegation.parent_session_id.clone(),
            initiating_principal_id: None,
            kind: ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            model_alias: None,
            reasoning_effort: None,
            response_annotations: crate::response_annotations::Protocol::On,
            supervision: ThreadSupervision::runtime("test"),
        })
        .await
        .unwrap();
    let activation = f
        .store
        .ensure_thread_activation(NewThreadActivation {
            id: "parent-activation".into(),
            root_turn_id: parent.root_turn_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: "parent-trigger".into(),
            trigger_sequence: 1,
            trigger_kind: "chat/schedule_due".into(),
            parent_activation_id: None,
        })
        .await
        .unwrap();
    let request = Event::new(
        "delegate_request_test".into(),
        "Parent-Agent".into(),
        TYPE_AGENT_CALL.into(),
        "chat/delegate".into(),
        json!({
            "context_id":parent.context_id, "session_id":parent.session_id,
            "parent_context_id":parent.context_id, "parent_session_id":parent.session_id,
            "mode":"attached", "delegation_id":delegation.id,
            "thread_id":parent.id, "root_turn_id":parent.root_turn_id, "activation_id":activation.id
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    f.store.append(request.clone()).await.unwrap();
    if supersede {
        let current = f.store.get_thread(&parent.id).await.unwrap().unwrap();
        let correction = crate::memory::thread_supersede_event(
            &current,
            "Corrected intent",
            "test fence",
            "test-host",
        );
        assert!(matches!(
            f.store.supersede_thread(&current.id, current.revision, &correction).await.unwrap(),
            ThreadMutation::Updated(next) if next.generation > activation.generation
        ));
    }
    (parent, activation, request)
}

#[tokio::test]
async fn delegation_inherits_the_callers_bound_or_deferred_node_before_session_defaults() {
    for bound in [true, false] {
        let f = Fixture::new().await;
        let (parent, _, mut request) = attached_parent(&f, false).await;
        let local = crate::execution_target::DEFAULT_EXECUTION_TARGET_ID;
        let (chosen, default, key) = if bound {
            f.store
                .bind_thread_target(&parent.id, parent.revision, local)
                .await
                .unwrap();
            (local, "phone", "target_id")
        } else {
            f.store
                .append(Event::new(
                    parent.root_turn_id.clone(),
                    "Human".into(),
                    TYPE_USER_MESSAGE.into(),
                    "chat/user_message".into(),
                    json!({"session_id":parent.session_id, "context_id":parent.context_id,
                       "deferred_target_id":"phone","text":"offline selection"})
                    .as_object()
                    .unwrap()
                    .clone(),
                ))
                .await
                .unwrap();
            ("phone", local, "deferred_target_id")
        };
        f.store
            .update_session(
                &parent.session_id,
                SessionUpdate {
                    default_target_id: Some(Some(default.into())),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        f.orchestrator.bus.subscribe_ordered_observer(
            "chat/user_message".into(),
            Arc::new(move |ev| {
                tx.try_send(ev).unwrap();
                Box::pin(async { Ok(()) })
            }),
        );
        request.payload.extend(
            json!({
                "child_session_id":"new-session","child_context_id":"new-context",
                "delegation_id":"delegation_new","task":"Check target",
                "context_scope":"blank","target_id":"not-a-trusted-route"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        f.orchestrator.start_delegation(&request).await.unwrap();
        let started = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started.payload[key], chosen);
        assert_eq!(started.payload.contains_key("target_id"), bound);
        assert_eq!(started.payload.contains_key("deferred_target_id"), !bound);
        assert_eq!(
            f.store
                .get_session("new-session")
                .await
                .unwrap()
                .unwrap()
                .default_target_id
                .as_deref(),
            Some(chosen)
        );
        assert_eq!(
            f.store
                .get_session(&parent.session_id)
                .await
                .unwrap()
                .unwrap()
                .default_target_id
                .as_deref(),
            Some(default)
        );
    }
}

#[tokio::test]
async fn attached_delegation_retains_the_receipt_without_waking_a_superseding_parent() {
    for supersede in [false, true] {
        let f = Fixture::new().await;
        let (parent, activation, _) = attached_parent(&f, supersede).await;
        let deliveries = Arc::new(std::sync::atomic::AtomicUsize::default());
        let observed = deliveries.clone();
        f.orchestrator.bus.subscribe_ordered_observer(
            "chat/tool_output".into(),
            Arc::new(move |_| {
                observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async { Ok(()) })
            }),
        );
        f.recover().await;
        let failed = f.delegation().await;
        assert_eq!(failed.status, DelegationStatus::Failed);
        let receipts = f.results().await;
        assert_eq!(receipts.len(), 1);
        let receipt = &receipts[0];
        assert_eq!(failed.result_event_id.as_ref(), Some(&receipt.id));
        assert_eq!(receipt.payload["parent_activation_id"], activation.id);
        let signal = f
            .store
            .thread_signal_for_event(&parent.context_id, &receipt.id)
            .await
            .unwrap();
        let dispatched = deliveries.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            (signal.is_some(), dispatched),
            (!supersede, usize::from(!supersede)),
            "the old parent must not deliver into a later generation: {signal:?}"
        );
        assert_eq!(receipt.payload["thread_generation"], activation.generation);
        assert!(f
            .store
            .get_thread_by_root(&receipt.id)
            .await
            .unwrap()
            .is_none());
    }
}

#[tokio::test]
async fn attached_delegation_start_error_does_not_wake_a_superseding_parent() {
    for supersede in [false, true] {
        let f = Fixture::new().await;
        let (parent, _, mut invalid) = attached_parent(&f, supersede).await;
        // Reject before creating a scaffold, retaining the original return route.
        invalid.id = "delegate_request_missing".into();
        invalid
            .payload
            .insert("delegation_id".into(), json!("delegation_missing"));
        f.orchestrator.handle_delegate_event(invalid).await.unwrap();
        let receipts = f.results().await;
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].payload["tool_status"], "error");
        let signal = f
            .store
            .thread_signal_for_event(&parent.context_id, &receipts[0].id)
            .await
            .unwrap();
        assert_eq!(signal.is_some(), !supersede, "{signal:?}");
    }
}

#[tokio::test]
async fn attached_delegation_legacy_repair_does_not_wake_a_superseding_parent() {
    for supersede in [false, true] {
        let f = Fixture::new().await;
        let (parent, _, _) = attached_parent(&f, supersede).await;
        let receipt = Event::new(
            "legacy-receipt".into(),
            "Sub-Agent".into(),
            TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            json!({"context_id":parent.context_id,"session_id":parent.session_id,
                "delegation_id":"delegation_test","tool_name":"delegate","tool_status":"success"})
            .as_object()
            .unwrap()
            .clone(),
        );
        assert!(f
            .store
            .commit_delegation_result("delegation_test", &receipt)
            .await
            .unwrap());
        f.orchestrator
            .recover_misrouted_attached_delegation_results(f.store.as_ref())
            .await
            .unwrap();
        let signal = f
            .store
            .thread_signal_for_event(
                &parent.context_id,
                "delegation_result_route_recovery_delegation_test",
            )
            .await
            .unwrap();
        assert_eq!(signal.is_some(), !supersede, "{signal:?}");
        assert_eq!(
            f.delegation().await.result_event_id.as_ref(),
            Some(&receipt.id)
        );
    }
}

#[tokio::test]
async fn delegation_result_progress_reply_cannot_complete_original_task() {
    for topic in ["chat/reply", "chat/no_reply"] {
        let f = Fixture::new().await;
        let task = f.root("delegation_start_delegation_test_123", true).await;
        let progress = f.root("progress-inquiry", false).await;
        let reply = f
            .reply(&progress, "code-not-changed-yet", topic, true)
            .await;
        f.orchestrator.handle_chat_event(reply).await.unwrap();
        assert_eq!(f.delegation().await.status, DelegationStatus::Running);
        assert!(f.results().await.is_empty());
        assert!(!f
            .store
            .get_thread_by_root(&task.id)
            .await
            .unwrap()
            .unwrap()
            .lifecycle
            .is_terminal());

        let actual = f
            .reply(&task, "actual-task-result", "runtime/thread_result", true)
            .await;
        f.orchestrator
            .handle_chat_event(actual.clone())
            .await
            .unwrap();
        f.orchestrator
            .handle_chat_event(actual.clone())
            .await
            .unwrap();
        assert_eq!(f.delegation().await.status, DelegationStatus::Completed);
        let results = f.results().await;
        assert_eq!(
            results.len(),
            1,
            "duplicate delivery must remain idempotent"
        );
        assert_eq!(
            results[0].payload.get("source_event_id"),
            Some(&json!(actual.id))
        );
    }
}

#[tokio::test]
async fn delegation_result_requires_committed_terminal_outcome_not_just_reply_topic() {
    let f = Fixture::new().await;
    let task = f.root("delegation_start_delegation_test_123", true).await;
    let draft = f
        .reply(&task, "still-waiting", "chat/no_reply", false)
        .await;
    f.orchestrator
        .handle_chat_event(draft.clone())
        .await
        .unwrap();
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
    let actual = f.reply(&task, "committed-result", "chat/reply", true).await;
    f.orchestrator.handle_chat_event(draft).await.unwrap();
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
    f.orchestrator.handle_chat_event(actual).await.unwrap();
    assert_eq!(f.delegation().await.status, DelegationStatus::Completed);
}

#[tokio::test]
async fn delegation_result_recovery_does_not_use_progress_reply_for_open_task() {
    let f = Fixture::new().await;
    let task = f.root("delegation_start_delegation_test_123", true).await;
    f.activate(&task).await;
    let progress = f.root("progress-inquiry", false).await;
    f.reply(&progress, "code-not-changed-yet", "chat/reply", true)
        .await;
    f.recover().await;
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
    assert!(f.results().await.is_empty());
}

#[tokio::test]
async fn delegation_result_recovery_reads_original_thread_result_not_latest_session_reply() {
    let f = Fixture::new().await;
    let task = f.root("delegation_start_delegation_test_123", true).await;
    let actual = f
        .reply(&task, "actual-task-result", "runtime/thread_result", true)
        .await;
    let progress = f.root("progress-inquiry", false).await;
    f.activate(&progress).await;
    for i in 0..105 {
        f.reply(
            &progress,
            &format!("unrelated-result-{i}"),
            "chat/reply",
            false,
        )
        .await;
    }
    f.recover().await;
    assert_eq!(f.delegation().await.status, DelegationStatus::Completed);
    let results = f.results().await;
    assert_eq!(results.len(), 1);
    assert_eq!(
        results[0].payload.get("source_event_id"),
        Some(&json!(actual.id))
    );
}

#[tokio::test]
async fn delegation_result_recovery_without_original_task_cannot_claim_progress_as_success() {
    let f = Fixture::new().await;
    let progress = f.root("progress-inquiry", false).await;
    f.reply(&progress, "code-not-changed-yet", "chat/reply", true)
        .await;
    f.recover().await;
    assert_eq!(f.delegation().await.status, DelegationStatus::Failed);
    assert!(f
        .results()
        .await
        .iter()
        .all(|event| event.payload.get("source_event_id").is_none()));
}

#[tokio::test]
async fn restart_does_not_cancel_a_thread_waiting_on_a_paused_schedule() {
    use crate::memory::{NewSchedule, ScheduleStatus, ScheduleStore};
    let f = Fixture::new().await;
    let task = f.root("delegation-start", true).await;
    let id = stable_thread_id(&task.id);
    let schedule = f
        .store
        .ensure_schedule(NewSchedule {
            id: "paused".into(),
            thread_id: id.clone(),
            source_turn_id: task.id,
            intent: "wait".into(),
            model_alias: None,
            reasoning_effort: None,
            not_before: Some(Utc::now() + chrono::Duration::hours(1)),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    f.store
        .pause_schedule(&schedule.id, schedule.revision)
        .await
        .unwrap();
    assert_eq!(
        f.store
            .get_schedule(&schedule.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Paused
    );
    f.orchestrator.reconcile_orphaned_threads().await.unwrap();
    assert_eq!(
        f.store.get_thread(&id).await.unwrap().unwrap().lifecycle,
        ThreadLifecycle::Open
    );
    f.recover().await;
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
}

#[tokio::test]
async fn restart_does_not_cancel_a_thread_with_an_armed_wait() {
    let f = Fixture::new().await;
    let task = f.root("delegation-start", true).await;
    let id = stable_thread_id(&task.id);
    f.orchestrator
        .arm_thread_wait(
            "child-context",
            "child-session",
            &id,
            "prior-attempt",
            600,
            true,
        )
        .await
        .unwrap();
    f.orchestrator.reconcile_orphaned_threads().await.unwrap();
    assert_eq!(
        f.store.get_thread(&id).await.unwrap().unwrap().lifecycle,
        ThreadLifecycle::Open
    );
    f.recover().await;
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
}

#[tokio::test]
async fn delegation_result_recovery_keeps_an_original_task_with_a_committed_wake() {
    let f = Fixture::new().await;
    let task = f.root("delegation-start", true).await;
    let thread_id = stable_thread_id(&task.id);
    let wake = Event::new(
        "queued-child-wake".into(),
        "Runtime".into(),
        TYPE_TOOL_OUTPUT.into(),
        "chat/tool_output".into(),
        json!({
            "context_id": "child-context", "session_id": "child-session",
            "thread_id": thread_id, "root_turn_id": task.id,
            "tool_name":"read", "tool_status":"success", "text":"ready to resume"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    f.store
        .append_to_thread(wake.clone(), &thread_id)
        .await
        .unwrap();
    f.recover().await;
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
    assert!(f.results().await.is_empty());
    assert_eq!(
        f.store
            .next_pending_thread_signal(&thread_id)
            .await
            .unwrap()
            .unwrap()
            .event_id,
        wake.id
    );
}

#[tokio::test]
async fn delegation_result_recovery_keeps_the_original_operator_cancellation() {
    let f = Fixture::new().await;
    let task = f.root("delegation-start", true).await;
    let thread = f.store.get_thread_by_root(&task.id).await.unwrap().unwrap();
    let cancelled = f
        .store
        .control_thread(
            &thread.id,
            thread.revision,
            ThreadControlAction::Cancel,
            Some("operator"),
            Some("test"),
        )
        .await
        .unwrap();
    let ThreadMutation::Updated(cancelled) = cancelled else {
        panic!("cancellation must commit")
    };
    let source = cancelled.result_event_id.unwrap();
    f.recover().await;
    assert_eq!(f.delegation().await.status, DelegationStatus::Cancelled);
    let results = f.results().await;
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].payload["source_event_id"], source);
    assert_eq!(results[0].payload["tool_status"], "cancelled");
}

#[tokio::test]
async fn delegation_result_replayed_request_cannot_archive_a_live_or_finished_child() {
    let f = Fixture::new().await;
    let request = Event::new(
        "delegate_request_replayed".into(),
        "Parent-Agent".into(),
        TYPE_AGENT_CALL.into(),
        "chat/delegate".into(),
        json!({
            "parent_context_id":"parent-context", "parent_session_id":"parent-session",
            "child_context_id":"replayed-context", "child_session_id":"replayed-session",
            "delegation_id":"delegation_replayed", "task":"Review", "context_scope":"blank", "mode":"detached"
        }).as_object().unwrap().clone(),
    );
    f.orchestrator
        .handle_delegate_event(request.clone())
        .await
        .unwrap();
    for status in [DelegationStatus::Running, DelegationStatus::Completed] {
        if status == DelegationStatus::Completed {
            f.store
                .update_delegation_status("delegation_replayed", status.clone(), Some("original"))
                .await
                .unwrap();
        }
        f.orchestrator
            .handle_delegate_event(request.clone())
            .await
            .unwrap();
        let record = f
            .store
            .get_delegation("delegation_replayed")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(record.status, status);
        assert_eq!(
            record.result_event_id.as_deref(),
            (status == DelegationStatus::Completed).then_some("original")
        );
        assert_eq!(
            f.store
                .get_session("replayed-session")
                .await
                .unwrap()
                .unwrap()
                .status,
            SessionStatus::Active
        );
        assert!(f.results().await.is_empty());
    }
}

#[tokio::test]
async fn delegation_result_recovers_failed_and_cancelled_original_outcomes_as_errors() {
    for (lifecycle, status) in [
        (ThreadLifecycle::Failed, DelegationStatus::Failed),
        (ThreadLifecycle::Cancelled, DelegationStatus::Cancelled),
    ] {
        let f = Fixture::new().await;
        let root = f.root("task", true).await;
        let terminal = f
            .reply(&root, "task-interrupted", "chat/reply", false)
            .await;
        let task = f.store.get_thread_by_root(&root.id).await.unwrap().unwrap();
        assert!(matches!(
            f.store
                .update_thread(
                    &task.id,
                    task.revision,
                    None,
                    Some(lifecycle),
                    Some("interrupted"),
                    Some(&terminal.id),
                    None,
                    None,
                )
                .await
                .unwrap(),
            ThreadMutation::Updated(_)
        ));
        f.recover().await;
        let record = f.delegation().await;
        assert_eq!(record.status, status);
        let results = f.results().await;
        assert_eq!(results.len(), 1);
        assert_eq!(record.result_event_id.as_ref(), Some(&results[0].id));
        assert_eq!(results[0].payload["source_event_id"], terminal.id);
        assert_eq!(
            results[0].payload["tool_status"],
            if status == DelegationStatus::Cancelled {
                "cancelled"
            } else {
                "error"
            }
        );
        let body: serde_json::Value =
            serde_json::from_str(results[0].payload["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["status"], status.as_str());
    }
}

#[tokio::test]
async fn delegation_result_recovery_retries_failed_receipt_write_atomically() {
    let f = Fixture::new().await;
    let snapshot = f.delegation().await;
    let writer = f.store.clone();
    f.orchestrator.bus.subscribe_durable(
        "*".into(),
        Arc::new(move |event| {
            let writer = writer.clone();
            Box::pin(async move { writer.append(event).await })
        }),
    );
    sqlx::query(
        "CREATE TRIGGER reject_return BEFORE INSERT ON events
         WHEN NEW.topic = 'chat/tool_output'
         BEGIN SELECT RAISE(ABORT, 'injected receipt fault'); END",
    )
    .execute(f.store.pool())
    .await
    .unwrap();
    let error = f
        .orchestrator
        .recover_delegation(f.store.as_ref(), snapshot.clone())
        .await
        .expect_err("return Event insertion must be attempted");
    assert!(
        error.to_string().contains("injected receipt fault"),
        "{error}"
    );
    let current = f.delegation().await;
    assert_eq!(current.status, DelegationStatus::Running);
    assert_eq!(current.result_event_id, None);
    assert!(f.results().await.is_empty());

    sqlx::query("DROP TRIGGER reject_return")
        .execute(f.store.pool())
        .await
        .unwrap();
    f.recover().await;
    let failed = f.delegation().await;
    assert_eq!(failed.status, DelegationStatus::Failed);
    let result_id = failed.result_event_id.unwrap();
    f.orchestrator
        .recover_delegation(f.store.as_ref(), snapshot)
        .await
        .unwrap();
    assert_eq!(
        f.delegation().await.result_event_id.as_ref(),
        Some(&result_id)
    );
    let results = f.results().await;
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].id, result_id);
    assert_eq!(results[0].payload["tool_status"], "error");
    let target = f
        .store
        .get_thread_by_root(&result_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        f.store
            .next_pending_thread_signal(&target.id)
            .await
            .unwrap()
            .unwrap()
            .event_id,
        result_id
    );
}

#[tokio::test]
async fn delegation_result_delivery_reply_cannot_complete_original_task() {
    let f = Fixture::new().await;
    let task = f.root("delegation_start_delegation_test_123", true).await;
    f.activate(&task).await;
    let mut delivery = Event::new(
        "delivery_reply_progress".into(),
        "Runtime-Delivery".into(),
        TYPE_AGENT_CALL.into(),
        "chat/reply".into(),
        json!({"context_id": "child-context", "session_id": "child-session",
            "root_turn_id": "delivery_reply_progress", "thread_kind": "delivery",
            "covers": ["progress-thread"], "text": "Code has not changed"})
        .as_object()
        .unwrap()
        .clone(),
    );
    f.store.append(delivery.clone()).await.unwrap();
    f.orchestrator
        .handle_chat_event(delivery.clone())
        .await
        .unwrap();
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
    // Even an incidental delegation_id is not proof of task ownership.
    delivery
        .payload
        .insert("delegation_id".into(), json!("delegation_test"));
    f.orchestrator.handle_chat_event(delivery).await.unwrap();
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
    assert!(f.results().await.is_empty());
}

#[tokio::test]
async fn delegation_result_rejects_missing_or_conflicting_causal_route() {
    let f = Fixture::new().await;
    let task = f.root("delegation_start_delegation_test_123", true).await;
    let result = f
        .reply(&task, "actual-task-result", "chat/reply", true)
        .await;
    for key in ["context_id", "session_id", "thread_id", "root_turn_id"] {
        for value in [None, Some(json!("unrelated"))] {
            let mut invalid = result.clone();
            invalid.payload.remove(key);
            if let Some(value) = value {
                invalid.payload.insert(key.into(), value);
            }
            assert!(
                !f.orchestrator
                    .complete_delegation_if_needed(&invalid, "child-session")
                    .await
                    .unwrap(),
                "accepted invalid {key}"
            );
        }
    }
    assert_eq!(f.delegation().await.status, DelegationStatus::Running);
    f.orchestrator.handle_chat_event(result).await.unwrap();
    assert_eq!(f.delegation().await.status, DelegationStatus::Completed);
}
