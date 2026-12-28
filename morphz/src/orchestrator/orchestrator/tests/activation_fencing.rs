use super::*;
use crate::memory::SessionTimelineStore;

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
    replacement_stays_active(false).await;
}

#[tokio::test]
async fn late_completion_cannot_hide_the_replacement_model_attempt() {
    replacement_stays_active(true).await;
}

async fn replacement_stays_active(late_completion: bool) {
    let (_dir, store, _, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let first_model = Arc::new(NamedReply(
        "late result",
        Some((Notify::new(), Notify::new())),
    ));
    let (started, release) = first_model.1.as_ref().unwrap();
    let next_model = Arc::new(WaitingModel(Notify::new()));
    let old = worker_with_client(&store, first_model.clone());
    let new = worker_with_client(&store, next_model.clone());
    let (late_tx, mut late_rx) = tokio::sync::mpsc::unbounded_channel();
    old.bus.subscribe(
        "runtime/model_stream".into(),
        Arc::new(move |event| {
            if event.payload["stream"]["text"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
            {
                late_tx.send(event).unwrap();
            }
            Box::pin(async { Ok(()) })
        }),
    );
    for worker in [&old, &new] {
        let sink = store.clone();
        worker.bus.subscribe_durable(
            "*".into(),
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
        _ = started.notified() => {}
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
    assert_eq!(live["activation_id"], row.id);
    let replacement_id = new.active_model_attempts.get(&row.id).unwrap().clone();
    assert_eq!(live["attempt_id"], replacement_id);
    assert_ne!(live["attempt_id"], row.id);
    assert_eq!(live["terminal"], false);
    if late_completion {
        let mut payload = live.clone();
        payload["text"] = json!("replacement progress");
        payload["first_visible_at"] = json!(Utc::now());
        store
            .append(Event::new(
                "replacement_draft".into(),
                "Model-Provider".into(),
                "runtime_control".into(),
                "runtime/model_public_output".into(),
                payload.as_object().unwrap().clone(),
            ))
            .await
            .unwrap();
        release.notify_one();
    }
    let result = tokio::time::timeout(Duration::from_secs(5), first)
        .await
        .unwrap();
    assert_eq!(latest().await, live, "old worker hid the active attempt");
    if late_completion {
        let visible = store
            .session_timeline_entry(&row.session_id, &format!("publication:{}", row.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            visible.event.id, "replacement_draft",
            "late model overwrote the new owner's public progress"
        );
        assert!(
            late_rx.try_recv().is_err(),
            "old worker still published live text after detecting takeover"
        );
    }
    result.unwrap();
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
    assert_eq!(terminal[0].payload["attempt_id"], replacement_id);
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

fn completion_route(thread: &ThreadRecord, row: &ThreadActivationRecord) -> ActivationRoute {
    ActivationRoute {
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
        thread_kind: thread.kind.as_str(),
        internal_child_handoff: false,
        returns_to_parent: thread.supervision.supervisor_kind.returns_to_parent(),
        inference_source: None,
        delivery_thread_ids: vec![],
    }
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
    let route = completion_route(&thread, row);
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

struct NamedReply(&'static str, Option<(Notify, Notify)>);

#[async_trait::async_trait]
impl Client for NamedReply {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<crate::llm::Response, DynError> {
        if let Some((started, release)) = &self.1 {
            started.notify_one();
            release.notified().await;
        }
        Ok(crate::llm::Response {
            content: self.0.to_string(),
            tool_calls: vec![],
        })
    }
}

#[tokio::test]
async fn takeover_does_not_recover_a_reply_written_after_the_owner_changed() {
    let (_dir, store, _, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let late = Arc::new(NamedReply(
        "previous worker",
        Some((Notify::new(), Notify::new())),
    ));
    let (started, release) = late.1.as_ref().unwrap();
    let old = worker_with_client(&store, late.clone());
    let new = worker_with_client(&store, Arc::new(NamedReply("current worker", None)));
    for worker in [&old, &new] {
        let sink = store.clone();
        worker.bus.subscribe_durable(
            "*".into(),
            Arc::new(move |event| {
                let sink = sink.clone();
                Box::pin(async move { sink.append(event).await.map(|_| ()) })
            }),
        );
    }
    let event = input(&store).await;
    let first = old.claim_thread_activation(&event).await.unwrap().unwrap();
    let row = first.record;
    old.activation_admission_slots.insert(
        row.id.clone(),
        Arc::new(ActivationAdmissionSlot::new(first._permit)),
    );
    let attempt = old.run_attempt(&row.session_id, &row, first.fresh_activation, false, None);
    tokio::pin!(attempt);
    tokio::select! {
        result = &mut attempt => panic!("first attempt ended early {result:?}"),
        _ = started.notified() => {}
        _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("first model did not start"),
    }
    let running = store.get_thread_activation(&row.id).await.unwrap().unwrap();
    let initial_tools = old.activation_route(&row.id).unwrap().native_calls_allowed;
    assert!(initial_tools);
    assert!(matches!(
        store
            .update_thread_activation(
                &running.id,
                running.revision,
                ThreadActivationStatus::Running,
                running.claimed_by.as_deref(),
                Some(Utc::now() - chrono::Duration::seconds(1)),
                None,
            )
            .await
            .unwrap(),
        ThreadActivationMutation::Updated(_)
    ));
    let second = tokio::time::timeout(Duration::from_secs(5), new.claim_thread_activation(&event))
        .await
        .expect("takeover claim")
        .unwrap()
        .unwrap();
    assert_ne!(second.record.claimed_by, row.claimed_by);
    // Let the first model finish in the gap before the next revocation poll.
    release.notify_one();
    let _late = tokio::time::timeout(Duration::from_secs(5), attempt)
        .await
        .unwrap();
    new.activation_admission_slots.insert(
        row.id.clone(),
        Arc::new(ActivationAdmissionSlot::new(second._permit)),
    );
    tokio::time::timeout(
        Duration::from_secs(6),
        new.run_attempt(
            &row.session_id,
            &second.record,
            second.fresh_activation,
            false,
            None,
        ),
    )
    .await
    .expect("replacement recovery")
    .unwrap();
    let replies = store
        .query(QueryFilter {
            session_id: Some(row.session_id.clone()),
            topic: Some("chat/reply".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].payload["text"], "current worker");
    assert_eq!(
        new.activation_route(&row.id).unwrap().native_calls_allowed,
        initial_tools
    );
    let drafts = store
        .query(QueryFilter {
            activation_id: Some(row.id.clone()),
            topic: Some("runtime/model_public_output".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(drafts.len(), 2);
    assert_ne!(
        drafts[0].payload["attempt_id"],
        drafts[1].payload["attempt_id"]
    );
    assert_eq!(
        drafts[1].payload["attempt_id"],
        replies[0].payload["model_attempt_id"]
    );
    let boundary = store
        .query(QueryFilter {
            event_id: Some(format!("call_{}_final", row.id)),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(boundary.len(), 1);
    assert_eq!(boundary[0].payload["text"], "current worker");
    let visible = store
        .session_timeline_entry(&row.session_id, &format!("publication:{}", row.id))
        .await
        .unwrap()
        .unwrap();
    assert!(visible.final_event);
    assert_eq!(visible.event.id, replies[0].id);
    let replacement_draft = format!(
        "publication:{}",
        drafts[1].payload["attempt_id"].as_str().unwrap()
    );
    assert!(
        store
            .session_timeline_entry(&row.session_id, &replacement_draft)
            .await
            .unwrap()
            .is_none_or(|item| item.final_event),
        "recovered reply remains visible as a second draft"
    );
}

#[tokio::test]
async fn recovered_execution_keeps_its_original_delivery_route() {
    let (_dir, store, thread, queued) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let original = worker(&store);
    let replacement = worker(&store);
    let ThreadActivationMutation::Updated(running) = store
        .update_thread_activation(
            &queued.id,
            queued.revision,
            ThreadActivationStatus::Running,
            Some(&original.runtime_claimant_id),
            Some(Utc::now() + chrono::Duration::seconds(20)),
            None,
        )
        .await
        .unwrap()
    else {
        panic!("first claim")
    };
    let call = Event::new(
        format!("call_{}", running.id),
        "Agent-Morphz".into(),
        TYPE_AGENT_CALL.into(),
        "chat/assistant_call".into(),
        json!({"context_id":thread.context_id,"session_id":thread.session_id,
        "activation_id":running.id,"thread_id":thread.id,"root_turn_id":thread.root_turn_id,
        "attempt_id":running.id,"model_attempt_id":running.id,"thread_generation":thread.generation,
        "terminal_outcome":true,"text":"saved execution result","tool_calls":[]})
        .as_object()
        .unwrap()
        .clone(),
    );
    assert!(store
        .append_activation_boundary(&call, &original.runtime_claimant_id, None)
        .await
        .unwrap()
        .is_some());
    let ThreadActivationMutation::Updated(queued) = store
        .update_thread_activation(
            &running.id,
            running.revision,
            ThreadActivationStatus::Queued,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    else {
        panic!("queue for recovery")
    };
    let ThreadActivationMutation::Updated(recovered) = store
        .update_thread_activation(
            &queued.id,
            queued.revision,
            ThreadActivationStatus::Running,
            Some(&replacement.runtime_claimant_id),
            Some(Utc::now() + chrono::Duration::seconds(20)),
            None,
        )
        .await
        .unwrap()
    else {
        panic!("replacement claim")
    };
    replacement
        .run_attempt(&thread.session_id, &recovered, false, false, None)
        .await
        .unwrap();
    let committed = store.get_thread(&thread.id).await.unwrap().unwrap();
    assert_eq!(
        committed.result_text.as_deref(),
        Some("saved execution result")
    );
    assert_eq!(
        committed.delivery_status,
        crate::memory::DeliveryStatus::Pending
    );
    let events = store
        .query(QueryFilter {
            event_id: committed.result_event_id,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(events[0].topic, "runtime/thread_result");
    assert!(store
        .get_runtime_timer(&delivery_flush_timer_id(&thread.session_id))
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn known_stale_attempt_never_starts_a_provider_stream() {
    let case = Takeover::start().await;
    let row = &case.original.record;
    let thread = case
        .store
        .get_thread_by_root(&row.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    case.old
        .activation_routes
        .insert(row.id.clone(), completion_route(&thread, row));
    let policy = EffectiveModelRequestPolicy {
        model_alias: "direct".into(),
        reasoning_effort: "provider_default".into(),
        thread_control_revision: None,
        session_snapshot: crate::model_selection::SessionEvaluationSnapshot::new(
            Some("direct"),
            None,
            true,
            true,
        ),
    };
    let error = match case
        .old
        .request_model_completion_with_policy(
            &row.session_id,
            &row.id,
            ModelCompletionInput {
                retained_images: &[],
                peer_activations: &[],
                history_page: None,
                cost_view: None,
                messages: vec![],
                tools: vec![],
                prompt_measurement: None,
                internal_return: None,
            },
            &policy,
        )
        .await
    {
        Ok(_) => panic!("stale attempt opened a provider stream"),
        Err(error) => error,
    };
    assert!(error.source.is::<LostActivationClaim>(), "{error}");
    case.assert_owner_preserved().await;
}

#[tokio::test]
async fn model_state_survives_transient_writer_contention() {
    let case = Takeover::start().await;
    let row = &case.replacement.record;
    let actor = &case.new;
    let thread = case
        .store
        .get_thread_by_root(&row.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    actor
        .activation_routes
        .insert(row.id.clone(), completion_route(&thread, row));
    let mut writer = case.store.pool().acquire().await.unwrap();
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *writer)
        .await
        .unwrap();
    let release = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(5300)).await;
        sqlx::query("COMMIT").execute(&mut *writer).await.unwrap();
    });
    let result = actor
        .record_model_attempt_terminal_state(&row.session_id, &row.id, "completed", None)
        .await;
    release.await.unwrap();
    result.unwrap();
    let events = case
        .store
        .query(QueryFilter {
            activation_id: Some(row.id.clone()),
            topic: Some("runtime/model_attempt_state".into()),
            latest_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].payload["state"], "completed");
}

#[tokio::test]
async fn active_claim_can_wait_after_a_peer_with_a_faster_clock() {
    let case = Takeover::start().await;
    let row = &case.replacement.record;
    let thread = case
        .store
        .get_thread_by_root(&row.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    let actor = &case.new;
    actor
        .activation_routes
        .insert(row.id.clone(), completion_route(&thread, row));
    let mut prior = actor
        .prepare_thread_wait(
            &row.context_id,
            &row.session_id,
            &thread.id,
            "prior-evaluation",
            1000,
            true,
        )
        .unwrap();
    prior.generation += 60_000_000_000;
    case.store
        .upsert_runtime_timer(prior.clone())
        .await
        .unwrap();
    assert!(case.store.cancel_runtime_timer(&prior.id).await.unwrap());
    let response = crate::llm::Response {
        content: String::new(),
        tool_calls: Vec::new(),
    };
    let manifest = ContextViewManifest::context_wide(&row.context_id, 1, 1, [], []);
    actor
        .yield_thread(
            &row.session_id,
            &row.id,
            "wait",
            ThreadYieldState {
                active_background_tasks: 0,
                pending_schedules: 0,
                has_pending_thread_group: false,
                waiting_on_delegation: false,
                pending_routed_inputs: 0,
                wait_secs: 10,
                wait_explicitly_requested: true,
            },
            &response,
            TerminalResponseEvidence {
                direct_reply: false,
                model_attempt_id: &row.id,
                annotation_bundle: None,
                context_view_manifest: &manifest,
                provider_continuation: None,
                prompt_cache_transport_seed: None,
                prompt_cache_lineage_step: None,
            },
        )
        .await
        .unwrap();
    let timer = case
        .store
        .get_runtime_timer(&prior.id)
        .await
        .unwrap()
        .unwrap();
    assert!(timer.generation > prior.generation);
    assert_eq!(timer.status, RuntimeTimerStatus::Pending);
    let waits = case
        .store
        .query(QueryFilter {
            activation_id: Some(row.id.clone()),
            topic: Some("runtime/thread_waiting".into()),
            latest_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(waits.len(), 1);
    assert_eq!(waits[0].payload["wait_timer_generation"], timer.generation);
}

#[tokio::test]
async fn stale_worker_cannot_replace_the_current_owners_wait_timer() {
    let case = Takeover::start().await;
    let row = &case.original.record;
    let thread = case
        .store
        .get_thread_by_root(&row.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    for actor in [&case.old, &case.new] {
        actor
            .activation_routes
            .insert(row.id.clone(), completion_route(&thread, row));
    }
    let live = case
        .new
        .arm_thread_wait(
            &row.context_id,
            &row.session_id,
            &thread.id,
            &row.id,
            900,
            true,
        )
        .await
        .unwrap();
    let response = crate::llm::Response {
        content: String::new(),
        tool_calls: Vec::new(),
    };
    let manifest = ContextViewManifest::context_wide(&row.context_id, 1, 1, [], []);
    let rejected = case
        .old
        .yield_thread(
            &row.session_id,
            &row.id,
            "wait",
            ThreadYieldState {
                active_background_tasks: 0,
                pending_schedules: 0,
                has_pending_thread_group: false,
                waiting_on_delegation: false,
                pending_routed_inputs: 0,
                wait_secs: 10,
                wait_explicitly_requested: true,
            },
            &response,
            TerminalResponseEvidence {
                direct_reply: false,
                model_attempt_id: &row.id,
                annotation_bundle: None,
                context_view_manifest: &manifest,
                provider_continuation: None,
                prompt_cache_transport_seed: None,
                prompt_cache_lineage_step: None,
            },
        )
        .await;
    assert!(rejected.is_err());
    let timer = case
        .store
        .get_runtime_timer(&live.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(timer.generation, live.generation);
    assert_eq!(timer.payload, live.payload);
}

#[tokio::test]
async fn attached_snapshot_cannot_skip_delivery_after_ownership_transfer() {
    let (_dir, store, mut snapshot, queued) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let worker = worker(&store);
    let ThreadActivationMutation::Updated(row) = store
        .update_thread_activation(
            &queued.id,
            queued.revision,
            ThreadActivationStatus::Running,
            Some(&worker.runtime_claimant_id),
            Some(Utc::now() + chrono::Duration::seconds(20)),
            None,
        )
        .await
        .unwrap()
    else {
        panic!("claim")
    };
    // The in-flight Evaluation holds the before-transfer snapshot while the
    // authoritative Thread now delivers independently of its former parent.
    snapshot.supervision = crate::memory::ThreadSupervision::attached("parent", 1, "owner");
    worker
        .activation_routes
        .insert(row.id.clone(), completion_route(&snapshot, &row));
    worker
        .publish_thread_result(
            &row.session_id,
            &row.id,
            None,
            &snapshot,
            "transferred".into(),
            vec![],
        )
        .await
        .unwrap();
    let current = store.get_thread(&snapshot.id).await.unwrap().unwrap();
    assert_eq!(
        current.delivery_status,
        crate::memory::DeliveryStatus::Pending
    );
    assert!(store
        .get_runtime_timer(&delivery_flush_timer_id(&row.session_id))
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn recovered_off_native_wait_reuses_the_committed_timer() {
    struct Wait;

    #[async_trait::async_trait]
    impl Client for Wait {
        async fn create_completion(
            &self,
            _messages: Vec<Message>,
            tools: Vec<ToolDefinition>,
        ) -> Result<crate::llm::Response, DynError> {
            assert!(tools.iter().any(|tool| tool.name == "no_reply"));
            Ok(crate::llm::Response {
                content: String::new(),
                tool_calls: vec![crate::llm::ToolCallRepr {
                    id: "wait-on-schedule".into(),
                    r#type: "function".into(),
                    func_name: "no_reply".into(),
                    arguments: json!({"mode":"wait","wait_secs":900}).to_string(),
                }],
            })
        }
    }

    let (_dir, store, input, thread, boundary) =
        interrupt_scheduled_execution(Arc::new(Wait), "runtime/thread_waiting", false).await;
    assert_eq!(
        boundary.payload["tool_calls"][0]["function"]["name"],
        "no_reply"
    );
    let timer_id = thread_wait_timer_id(&thread.id);
    let timer = store.get_runtime_timer(&timer_id).await.unwrap().unwrap();
    assert_eq!(timer.status, RuntimeTimerStatus::Pending);
    assert_eq!(boundary.payload["wait_timer_generation"], timer.generation);

    resume_scheduled_execution(&store, &input).await;
    assert_eq!(
        store.get_runtime_timer(&timer_id).await.unwrap(),
        Some(timer)
    );
    let current = store.get_thread(&thread.id).await.unwrap().unwrap();
    assert!(!current.lifecycle.is_terminal());
    assert!(current.result_event_id.is_none());
}

#[tokio::test]
async fn recovered_user_execution_with_future_schedule_keeps_direct_reply() {
    assert_scheduled_execution_reply(false, false).await;
}

#[tokio::test]
async fn earlier_scheduled_user_reply_remains_direct_after_upgrade() {
    assert_scheduled_execution_reply(true, false).await;
}

#[tokio::test]
async fn earlier_reply_after_a_tool_remains_direct_after_upgrade() {
    assert_scheduled_execution_reply(true, true).await;
}

async fn assert_scheduled_execution_reply(before_upgrade: bool, after_tool: bool) {
    let (_dir, store, input, thread, boundary) = interrupt_scheduled_execution(
        Arc::new(NamedReply("saved direct reply", None)),
        "chat/assistant_call",
        after_tool,
    )
    .await;
    assert_eq!(boundary.payload["terminal_outcome"], true);
    assert_eq!(boundary.payload["text"], "saved direct reply");
    if before_upgrade {
        let updated = sqlx::query(
            "UPDATE events SET payload=json_remove(payload,'$.direct_reply') WHERE id=?",
        )
        .bind(&boundary.id)
        .execute(store.pool())
        .await
        .unwrap();
        assert_eq!(updated.rows_affected(), 1);
    } else {
        assert_eq!(boundary.payload["direct_reply"], true);
    }

    resume_scheduled_execution(&store, &input).await;
    let current = store.get_thread(&thread.id).await.unwrap().unwrap();
    let outcomes = store
        .query(QueryFilter {
            event_id: Some(current.result_event_id.clone().unwrap()),
            top_k: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        outcomes[0].topic, "chat/reply",
        "an answer to the waiting user changed route to {:?}",
        current.delivery_status
    );
    assert_eq!(outcomes[0].payload["text"], boundary.payload["text"]);
    assert_eq!(
        outcomes[0].payload["model_attempt_id"],
        boundary.payload["model_attempt_id"]
    );
    assert!(store
        .get_runtime_timer(&delivery_flush_timer_id(&thread.session_id))
        .await
        .unwrap()
        .is_none());
}

// Stop a real native Evaluation synchronously after its immutable boundary
// commits, before it can publish the outcome or finish its Activation.
async fn interrupt_scheduled_execution(
    client: Arc<dyn Client>,
    topic: &'static str,
    after_tool: bool,
) -> (TempDir, Arc<SqliteStore>, Event, ThreadRecord, Event) {
    use crate::memory::{NewSchedule, ScheduleStore};

    let (dir, store, _, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let original = worker_with_client(&store, client);
    let root = input(&store).await;
    let input = if after_tool {
        let trigger = Event::new(
            "interrupted-after-tool".into(),
            "System-Executor".into(),
            TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            json!({"context_id":"group-context", "session_id":"group-session",
                "root_turn_id":root.id,"tool_call_id":"prior-tool","tool_name":"route_probe",
                "text":"prior tool result"})
            .as_object()
            .unwrap()
            .clone(),
        );
        store.append(trigger.clone()).await.unwrap();
        trigger
    } else {
        root.clone()
    };
    let admitted = original
        .claim_thread_activation(&input)
        .await
        .unwrap()
        .unwrap();
    let row = admitted.record;
    original.activation_admission_slots.insert(
        row.id.clone(),
        Arc::new(ActivationAdmissionSlot::new(admitted._permit)),
    );
    let initial = store.get_thread_by_root(&root.id).await.unwrap().unwrap();
    let ThreadMutation::Updated(thread) = store
        .update_thread(
            &initial.id,
            initial.revision,
            Some(ThreadKind::Execution),
            None,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    else {
        panic!("promote user turn to execution")
    };
    assert_eq!(thread.response_annotations, ResponseAnnotationProtocol::Off);
    let schedule = store
        .ensure_schedule(NewSchedule {
            id: "future-followup".into(),
            thread_id: thread.id.clone(),
            source_turn_id: root.id.clone(),
            intent: "future follow-up".into(),
            model_alias: None,
            reasoning_effort: None,
            not_before: Some(Utc::now() + chrono::Duration::hours(24)),
            interval_seconds: None,
            dependency_thread_ids: vec![],
        })
        .await
        .unwrap();
    assert_eq!(schedule.status, ScheduleStatus::Queued);

    let sink = store.clone();
    original.bus.subscribe_durable(
        "*".into(),
        Arc::new(move |event| {
            let sink = sink.clone();
            Box::pin(async move { sink.append(event).await.map(|_| ()) })
        }),
    );
    let (published, mut observed) = tokio::sync::mpsc::unbounded_channel();
    original.bus.subscribe(
        "*".into(),
        Arc::new(move |event| {
            let published = published.clone();
            Box::pin(async move {
                if event.topic == topic {
                    published.send(event).unwrap();
                    std::future::pending::<()>().await;
                }
                Ok(())
            })
        }),
    );
    let event = tokio::select! {
        result = original.run_attempt(&row.session_id, &row, admitted.fresh_activation, false, None) =>
            panic!("attempt ended before {topic}: {result:?}"),
        event = observed.recv() => event.unwrap(),
        _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("missing {topic}"),
    };
    assert_eq!(event.id, format!("call_{}_final", row.id));
    let boundary = original
        .context_engine
        .find_event(&row.context_id, &event.id)
        .await
        .unwrap()
        .unwrap();
    assert!(boundary
        .payload
        .contains_key(response_annotations::BUNDLE_PAYLOAD_KEY));
    assert!(store
        .get_thread(&thread.id)
        .await
        .unwrap()
        .unwrap()
        .result_event_id
        .is_none());
    (dir, store, input, thread, boundary)
}

async fn resume_scheduled_execution(store: &Arc<SqliteStore>, input: &Event) {
    let replacement = worker(store);
    let row = store
        .get_thread_activation(&stable_thread_activation_id(&input.id))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        store
            .update_thread_activation(
                &row.id,
                row.revision,
                ThreadActivationStatus::Queued,
                None,
                None,
                None,
            )
            .await
            .unwrap(),
        ThreadActivationMutation::Updated(_)
    ));
    // Startup requeues the same Activation and annotates its original,
    // already-owned trigger. This is not a fresh input cancelling a wait.
    let mut trigger = input.clone();
    trigger.sequence = Some(row.trigger_sequence);
    trigger
        .payload
        .insert("runtime_force_evaluation".into(), json!(true));
    trigger
        .payload
        .insert("runtime_recovery_activation_id".into(), json!(row.id));
    let recovered = replacement
        .claim_thread_activation(&trigger)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.record.id, row.id);
    assert_ne!(recovered.record.claimed_by, row.claimed_by);
    replacement.activation_admission_slots.insert(
        row.id.clone(),
        Arc::new(ActivationAdmissionSlot::new(recovered._permit)),
    );
    replacement
        .run_attempt(
            &row.session_id,
            &recovered.record,
            recovered.fresh_activation,
            false,
            None,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn delivery_snapshot_does_not_substitute_new_pending_threads() {
    let (_dir, store, first, _) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let worker = worker(&store);
    let row = worker
        .claim_thread_activation(&input(&store).await)
        .await
        .unwrap()
        .unwrap()
        .record;
    let second = store
        .get_thread_by_root(&row.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    let mut route = completion_route(&second, &row);
    route.thread_kind = "delivery";
    let snapshot = |ids: Vec<String>| {
        let mut r = route.clone();
        r.delivery_thread_ids = ids;
        worker.activation_routes.insert(row.id.clone(), r);
    };
    let current = || worker.delivery_snapshot_is_current("group-session", &row.id);
    sqlx::query("UPDATE threads SET delivery_status='pending' WHERE id IN (?,?)")
        .bind(&first.id)
        .bind(&second.id)
        .execute(store.pool())
        .await
        .unwrap();
    snapshot(vec![first.id.clone()]);
    assert!(current().await.unwrap());
    sqlx::query("UPDATE threads SET delivery_status='delivered' WHERE id=?")
        .bind(&first.id)
        .execute(store.pool())
        .await
        .unwrap();
    assert!(!current().await.unwrap());
    snapshot(vec![first.id.clone(), second.id.clone()]);
    assert!(!current().await.unwrap());
    let batch = [first.id.clone(), second.id.clone()];
    assert!(!worker
        .superseded_delivery("group-session", &batch, "other")
        .await
        .unwrap());
    sqlx::query("UPDATE threads SET delivery_event_id='winning-reply' WHERE id=?")
        .bind(&first.id)
        .execute(store.pool())
        .await
        .unwrap();
    assert!(!worker
        .superseded_delivery("group-session", &batch, "winning-reply")
        .await
        .unwrap());
    assert!(worker
        .superseded_delivery("group-session", &batch, "other")
        .await
        .unwrap());
    snapshot(vec![second.id.clone()]);
    assert!(current().await.unwrap());
}
