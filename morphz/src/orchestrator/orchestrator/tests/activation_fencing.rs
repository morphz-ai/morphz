use super::*;

fn worker(store: &Arc<SqliteStore>) -> Arc<Orchestrator> {
    worker_with_client(store, Arc::new(NeverCalledClient))
}

fn worker_with_client(store: &Arc<SqliteStore>, client: Arc<dyn Client>) -> Arc<Orchestrator> {
    let mut config = OrchestratorConfig::default();
    config.activation_admission.max_in_flight = 1;
    let context =
        ContextEngine::new(store.clone(), config.clone()).with_session_store(store.clone());
    let worker = Orchestrator::new_test_with_context_engine(
        Arc::new(InMemoryEventBus::new()),
        store.clone(),
        Some(store.clone()),
        store.clone(),
        client,
        Arc::new(Registry::new()),
        config,
        Arc::new(context),
        Arc::new(TimerEngine::new(store.clone())),
        Some(Arc::new(ExecutionJobManager::new(
            store.clone() as Arc<dyn ExecutionJobStore>
        ))),
    )
    .unwrap();
    worker
        .session_contexts
        .insert("group-session".into(), "group-context".into());
    worker
}

struct WaitingModel(Notify);

#[async_trait::async_trait]
impl Client for WaitingModel {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<crate::llm::Response, DynError> {
        self.0.notify_one();
        std::future::pending().await
    }
}

#[tokio::test]
async fn revocation_cannot_hide_the_replacement_model_attempt() {
    let (_dir, store, _, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let first_model = Arc::new(WaitingModel(Notify::new()));
    let next_model = Arc::new(WaitingModel(Notify::new()));
    let old = worker_with_client(&store, first_model.clone());
    let new = worker_with_client(&store, next_model.clone());
    for worker in [&old, &new] {
        let sink = store.clone();
        worker.bus.subscribe_durable(
            "runtime/model_attempt_state".into(),
            Arc::new(move |event| {
                let sink = sink.clone();
                Box::pin(async move { sink.append(event).await.map(|_| ()) })
            }),
        );
    }
    let event = input(&store).await;
    // Stop polling A between its request and the next durable-revocation
    // poll. B can legitimately start on the same Activation in that gap.
    let first = old.process_routed_event(event.clone());
    tokio::pin!(first);
    tokio::select! {
        _ = first_model.0.notified() => {}
        result = &mut first => panic!("first attempt ended: {result:?}"),
        _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("first model did not start"),
    }
    let row = store
        .get_thread_activation(&stable_thread_activation_id(&event.id))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        store
            .update_thread_activation(
                &row.id,
                row.revision,
                ThreadActivationStatus::Running,
                row.claimed_by.as_deref(),
                Some(Utc::now() - chrono::Duration::seconds(1)),
                None,
            )
            .await
            .unwrap(),
        ThreadActivationMutation::Updated(_)
    ));
    let second = new.process_routed_event(event);
    tokio::pin!(second);
    tokio::select! {
        _ = next_model.0.notified() => {}
        result = &mut second => panic!("replacement attempt ended: {result:?}"),
        _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("replacement model did not start"),
    }
    let latest = || async {
        store
            .active_attempt_page(&row.context_id, &row.session_id, None, 8)
            .await
            .unwrap()
            .items
            .into_iter()
            .find(|item| item.id == row.id)
            .unwrap()
            .payload
            .unwrap()
    };
    let live = latest().await;
    assert_eq!(live["attempt_id"], row.id);
    assert_eq!(live["terminal"], false);
    tokio::time::timeout(Duration::from_secs(5), first)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        latest().await,
        live,
        "old cancellation hid the active attempt"
    );
    new.activation_cancellations
        .request(&row.id, "cancel actual owner");
    tokio::time::timeout(Duration::from_secs(5), second)
        .await
        .unwrap()
        .unwrap();
    let terminal = store
        .query(QueryFilter {
            activation_id: Some(row.id),
            topic: Some("runtime/model_attempt_state".into()),
            latest_k: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(terminal[0].payload["state"], "cancelled");
    assert_eq!(terminal[0].payload["terminal"], true);
}

#[tokio::test]
async fn revocation_during_model_wait_keeps_replacement_jobs_alive() {
    let (_dir, store, _, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let model = Arc::new(WaitingModel(Notify::new()));
    let old = worker_with_client(&store, model.clone());
    let new = worker(&store);
    let event = input(&store).await;
    let first = {
        let event = event.clone();
        tokio::spawn(async move { old.process_routed_event(event).await })
    };
    tokio::time::timeout(Duration::from_secs(5), model.0.notified())
        .await
        .unwrap();
    let row = store
        .get_thread_activation(&stable_thread_activation_id(&event.id))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        store
            .update_thread_activation(
                &row.id,
                row.revision,
                ThreadActivationStatus::Running,
                row.claimed_by.as_deref(),
                Some(Utc::now() - chrono::Duration::seconds(1)),
                None,
            )
            .await
            .unwrap(),
        ThreadActivationMutation::Updated(_)
    ));
    let replacement = new.claim_thread_activation(&event).await.unwrap().unwrap();
    let job = store
        .create_execution_job(NewExecutionJob {
            id: "new-owner-job".into(),
            activation_id: row.id.clone(),
            thread_id: stable_thread_id(&row.root_turn_id),
            agent_id: row.agent_id,
            context_id: row.context_id,
            session_id: row.session_id,
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.into(),
            tool_call_id: "new-owner-call".into(),
            tool_name: "read".into(),
            request: json!({}),
            retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), first)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        store.get_execution_job(&job.id).await.unwrap().unwrap(),
        job
    );
    assert_eq!(
        store.get_thread_activation(&row.id).await.unwrap().unwrap(),
        replacement.record
    );
}

async fn input(store: &SqliteStore) -> Event {
    let event = Event::new(
        "lease-input".into(),
        "Test".into(),
        TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        json!({"context_id": "group-context", "session_id": "group-session", "text": "test"})
            .as_object()
            .unwrap()
            .clone(),
    );
    store.append(event.clone()).await.unwrap();
    event
}

#[tokio::test]
async fn admission_queue_time_does_not_consume_the_new_lease() {
    let (_dir, store, _, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let worker = worker(&store);
    let blocker = worker
        .activation_admission
        .acquire(AdmissionKey::new(
            "other",
            "other",
            "other",
            "other",
            AdmissionClass::InteractiveControl,
            0,
        ))
        .await
        .unwrap();
    let event = input(&store).await;
    let waiting = {
        let worker = worker.clone();
        tokio::spawn(async move {
            worker
                .claim_thread_activation(&event)
                .await
                .unwrap()
                .unwrap()
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while worker.activation_admission.snapshot().waiter_count == 0 {
            assert!(!waiting.is_finished());
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let release = Utc::now();
    drop(blocker);
    let admitted = waiting.await.unwrap();
    assert!(
        admitted.record.lease_expires_at.unwrap() >= release + worker.activation_lease_duration()
    );
}

struct Takeover {
    _dir: TempDir,
    store: Arc<SqliteStore>,
    old: Arc<Orchestrator>,
    new: Arc<Orchestrator>,
    original: AdmittedThreadActivation,
    replacement: AdmittedThreadActivation,
}

impl Takeover {
    async fn start() -> Self {
        let (dir, store, _, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
        let old = worker(&store);
        let new = worker(&store);
        let event = input(&store).await;
        let original = old.claim_thread_activation(&event).await.unwrap().unwrap();
        let row = &original.record;
        assert!(new.claim_thread_activation(&event).await.unwrap().is_none());
        // Expire the durable lease while the first worker still holds its local
        // permit. The second Runtime replays the original persisted input.
        assert!(matches!(
            store
                .update_thread_activation(
                    &row.id,
                    row.revision,
                    ThreadActivationStatus::Running,
                    row.claimed_by.as_deref(),
                    Some(Utc::now() - chrono::Duration::seconds(1)),
                    None,
                )
                .await
                .unwrap(),
            ThreadActivationMutation::Updated(_)
        ));
        let replacement = new.claim_thread_activation(&event).await.unwrap().unwrap();
        assert_eq!(row.id, replacement.record.id);
        assert_ne!(row.claimed_by, replacement.record.claimed_by);
        Self {
            _dir: dir,
            store,
            old,
            new,
            original,
            replacement,
        }
    }

    async fn assert_owner_preserved(&self) {
        let owner = &self.replacement.record;
        assert_eq!(
            &self
                .store
                .get_thread_activation(&owner.id)
                .await
                .unwrap()
                .unwrap(),
            owner
        );
        let timer = self
            .store
            .get_runtime_timer(&activation_lease_timer_id(&owner.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(timer.generation, owner.revision);
        assert_eq!(timer.status, RuntimeTimerStatus::Pending);
    }
}

#[tokio::test]
async fn stale_cancellation_cannot_close_reclaimed_work() {
    let case = Takeover::start().await;
    let stale = &case.original.record;
    assert!(durable_activation_revocation_reason(
        case.store.as_ref(),
        &stale.id,
        &case.old.runtime_claimant_id
    )
    .await
    .unwrap()
    .is_some());
    case.old
        .finish_thread_activation(stale, ThreadActivationStatus::Cancelled)
        .await
        .unwrap();
    case.assert_owner_preserved().await;
    // An ordinary heartbeat changes the revision but not the claim.
    let current = &case.replacement.record;
    case.new.renew_local_activation_leases().await.unwrap();
    let finished = case
        .new
        .finish_thread_activation(current, ThreadActivationStatus::Succeeded)
        .await
        .unwrap();
    assert_eq!(finished.status, ThreadActivationStatus::Succeeded);
    assert_eq!(finished.revision, current.revision + 2);
}

#[tokio::test]
async fn stale_snapshot_cannot_adopt_replacement_revision() {
    let case = Takeover::start().await;
    let stale = &case.original.record;
    let result = case.old.record_activation_context_snapshot(stale, 7).await;
    case.assert_owner_preserved().await;
    assert!(result.is_err());
    let result = case
        .old
        .rebind_activation_context_snapshot_after_maintenance(stale, 8)
        .await;
    case.assert_owner_preserved().await;
    assert!(result.is_err());
    case.new
        .record_activation_context_snapshot(&case.replacement.record, 7)
        .await
        .unwrap();
}

#[tokio::test]
async fn stale_outcome_cannot_commit_or_dispatch_on_a_new_lease() {
    let case = Takeover::start().await;
    let row = &case.original.record;
    let thread = case
        .store
        .get_thread_by_root(&row.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    let route = ActivationRoute {
        native_calls_allowed: false,
        return_binding: crate::session_io::response::ReturnBinding::new(
            &thread.id,
            thread.generation,
            &row.id,
            false,
        ),
        thread_id: thread.id.clone(),
        thread_generation: thread.generation,
        response_annotations: thread.response_annotations,
        activation_id: row.id.clone(),
        root_turn_id: thread.root_turn_id.clone(),
        trigger_event_id: row.trigger_event_id.clone(),
        trigger_sequence: row.trigger_sequence,
        initiating_principal_id: None,
        context_snapshot_version: None,
        model_alias: "test".into(),
        explicit_model_alias: None,
        explicit_reasoning_effort: None,
        reasoning_effort: "provider_default".into(),
        context_token_budget: None,
        thread_kind: "dialogue_turn",
        internal_child_handoff: false,
        returns_to_parent: false,
        inference_source: None,
        delivery_thread_ids: vec![],
    };
    case.old
        .activation_routes
        .insert(row.id.clone(), route.clone());
    case.new.activation_routes.insert(row.id.clone(), route);
    let reply = |id: &str| {
        Event::new(
        id.into(), "Test".into(), TYPE_AGENT_CALL.into(), "chat/reply".into(),
        json!({"context_id": row.context_id, "session_id": row.session_id, "thread_id": thread.id,
               "root_turn_id": row.root_turn_id, "activation_id": row.id, "text": id})
            .as_object().unwrap().clone(),
    )
    };
    let stale = reply("old-reply");
    let accepted = case
        .old
        .commit_and_dispatch_outcome(&row.id, &stale)
        .await
        .unwrap();
    assert!(
        !accepted,
        "the previous owner dispatched a reply for the new owner"
    );
    case.assert_owner_preserved().await;
    assert!(case
        .store
        .query(QueryFilter {
            event_id: Some(stale.id),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
    let fresh = reply("accepted-reply");
    assert!(case
        .new
        .commit_and_dispatch_outcome(&row.id, &fresh)
        .await
        .unwrap());
    assert_eq!(
        case.store
            .get_thread(&thread.id)
            .await
            .unwrap()
            .unwrap()
            .result_event_id,
        Some(fresh.id)
    );
}
