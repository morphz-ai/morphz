use super::*;
use crate::llm::{Message, Response, ToolCallRepr, ToolDefinition};
use crate::memory::*;
use crate::scheduler::{
    SchedulerDependencyFilter, SchedulerDependencyOwnerKind, SchedulerDependencyStatus,
};
use crate::tool::{
    ToolCausalRoute, CURRENT_ATTEMPT_ID, CURRENT_CAUSAL_ROUTE, CURRENT_CONTEXT_ID,
    CURRENT_SESSION_ID,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

struct CancelClient {
    calls: AtomicUsize,
}
#[async_trait::async_trait]
impl Client for CancelClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        assert!(
            tools.iter().any(|tool| tool.name == "thread_control"),
            "Thread control must reach the real model schema, not just Registry"
        );
        if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
            Ok(Response { content: String::new(), tool_calls: vec![ToolCallRepr {
                id: "cancel-model-child".into(), r#type: "function".into(), func_name: "thread_control".into(),
                arguments: json!({"thread_id":"model-child","expected_revision":1,"action":"cancel","reason":"user abandoned this pending work"}).to_string(),
            }] })
        } else {
            Ok(Response {
                content: "Cancellation complete".into(),
                tool_calls: vec![],
            })
        }
    }
}

async fn fixture() -> (crate::test_sqlite::TempSqliteDb, MorphzRuntime) {
    fixture_with_client(Arc::new(CancelClient {
        calls: AtomicUsize::new(0),
    }))
    .await
}

async fn fixture_with_client(
    client: Arc<dyn Client>,
) -> (crate::test_sqlite::TempSqliteDb, MorphzRuntime) {
    fixture_with_config(client, AppConfig::default()).await
}

async fn fixture_with_config(
    client: Arc<dyn Client>,
    mut config: AppConfig,
) -> (crate::test_sqlite::TempSqliteDb, MorphzRuntime) {
    // White-box fixtures using this harness assert Work tools (thread_control, objective_create) on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let file = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(file.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime
        .inner
        .store
        .create_agent_bundle(
            NewAgent {
                id: runtime.identity().agent_id.clone(),
                title: "Cancel chain".into(),
                root_context_id: runtime.identity().context_id.clone(),
            },
            NewCognitiveContext {
                id: runtime.identity().context_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                title: "Cancel chain".into(),
            },
            NewSession {
                id: "session-cancel-chain".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Cancel chain".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    runtime
        .bind_session_principal(
            "session-cancel-chain",
            PrincipalAssertion {
                principal_id: runtime.identity().principal_id.clone(),
                provider_id: "runtime-default".into(),
                assurance: "test".into(),
                display_name: None,
            },
        )
        .await
        .unwrap();
    (file, runtime)
}

struct ScriptedInterruptClient {
    responses: std::sync::Mutex<std::collections::VecDeque<Response>>,
    receipt_started: tokio::sync::Notify,
    receipt_release: tokio::sync::Notify,
}
#[async_trait::async_trait]
impl Client for ScriptedInterruptClient {
    async fn create_completion_bound_stream_with_options(
        &self,
        binding: &crate::llm::ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<crate::llm::PromptTokenCount>,
        stream: crate::llm::ModelStreamSender,
        options: crate::llm::ModelRequestOptions,
    ) -> Result<Response, RuntimeError> {
        super::tests::complete_scripted_with_options(
            self,
            binding,
            messages,
            tools,
            measurement,
            stream,
            options,
        )
        .await
    }

    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let response = self.responses.lock().unwrap().pop_front();
        match response {
            Some(response) => {
                if response.content == "simulate-receipt-overflow" {
                    assert!(["no_reply","deliver_message","schedule_tx"].iter().all(|name|tools.iter().any(|tool|tool.name==*name)),"receipt phase retains stable definitions; execution admission is independent");
                    return Err(Box::new(crate::llm::ModelFailure::new(
                        crate::llm::ModelFailureKind::ContextLimit,
                        "simulated provider context_length_exceeded during receipt",
                    )));
                }
                for call in &response.tool_calls {
                    if call.id == "forbidden-receipt-control" {
                        assert!(tools.iter().any(|tool|tool.name==call.func_name),"stable schema visibility does not grant receipt-phase execution permission");
                        continue;
                    }
                    assert!(tools.iter().any(|tool| tool.name == call.func_name));
                }
                if response.content.starts_with("The four replacement workers") {
                    assert!(
                        ["no_reply", "deliver_message", "schedule_tx"]
                            .iter()
                            .all(|name| tools.iter().any(|tool| tool.name == *name)),
                        "receipt phase retains stable definitions"
                    );
                    self.receipt_started.notify_one();
                    self.receipt_release.notified().await;
                }
                Ok(response)
            }
            None => std::future::pending().await,
        }
    }
}

#[tokio::test]
async fn directed_objective_interrupt_cancels_four_children_and_spawns_replacements_through_real_tool_outputs(
) {
    assert_directed_interrupt_chain(false).await;
}

#[tokio::test]
async fn directed_objective_interrupt_preserves_wait_through_nested_yao_infer() {
    assert_directed_interrupt_chain(true).await;
}

#[tokio::test]
async fn objective_create_prelude_and_sibling_infer_keep_ordinary_plan_authority() {
    let call = |id: &str, name: &str, arguments: Value| ToolCallRepr {
        id: id.into(),
        r#type: "function".into(),
        func_name: name.into(),
        arguments: arguments.to_string(),
    };
    let client = Arc::new(ScriptedInterruptClient {
        responses: std::sync::Mutex::new(std::collections::VecDeque::from([
            Response {
                content: String::new(),
                tool_calls: vec![
                    call(
                        "create-before-infer",
                        "objective_create",
                        json!({"stated_objective":"Complete a durable multi-stage analysis", "reason":"several supervised stages", "source_refs":[]}),
                    ),
                    call(
                        "prelude-infer",
                        "eval",
                        json!({"program":"(eval (infer (add 20 22)))"}),
                    ),
                ],
            },
            Response {
                content: "42".into(),
                tool_calls: vec![],
            },
        ])),
        receipt_started: Default::default(),
        receipt_release: Default::default(),
    });
    let (_file, runtime) = fixture_with_client(client).await;
    runtime.start().await.unwrap();
    let mut outputs = runtime.subscribe("chat/tool_output", 16);
    runtime
        .session("session-cancel-chain")
        .send(
            "Create a durable objective and begin analysis",
            "User",
            Some("prelude-message".into()),
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let output = outputs.recv().await.unwrap();
            if output.payload.get("tool_call_id").and_then(Value::as_str) == Some("prelude-infer") {
                assert_eq!(
                    output.payload.get("tool_status").and_then(Value::as_str),
                    Some("success"),
                    "{:?}",
                    output.payload
                );
                assert_eq!(
                    output.payload.get("text").and_then(Value::as_str),
                    Some("42")
                );
                break;
            }
        }
    })
    .await
    .unwrap();
    let plans = runtime
        .inner
        .store
        .list_plan_executions(PlanExecutionFilter {
            session_id: Some("session-cancel-chain".into()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(plans.len(), 1);
    assert_eq!(plans[0].status, PlanExecutionStatus::Succeeded);
    assert_eq!(plans[0].result_json, Some(json!(42)));
    assert!(plans[0].objective_id.is_some());
}

struct AmendmentClient {
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl Client for AmendmentClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        assert!(serde_json::to_string(&messages)
            .unwrap()
            .contains("AMENDED: include original evidence and regression checks"));
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(Response {
            content: "Amended contract read; existing scheduled work remains pending.".into(),
            tool_calls: vec![],
        })
    }
}

async fn waiting_amendment_fixture(
    runtime: &MorphzRuntime,
) -> (ObjectiveRecord, ScheduleRecord, Event) {
    let mut planner = thread(runtime, "amendment-planner");
    planner.initiating_principal_id = Some(runtime.identity().principal_id.clone());
    let parent = runtime.inner.store.ensure_thread(planner).await.unwrap();
    let objective = runtime
        .inner
        .store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "amendment-objective".into(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            coordinator_session_id: parent.session_id.clone(),
            delivery_session_id: parent.session_id.clone(),
            parent_objective_id: None,
            source_event_id: "amendment-source".into(),
            initiating_principal_id: parent.initiating_principal_id.clone(),
            stated_objective: "Keep one hourly research schedule".into(),
            token_budget: None,
        })
        .await
        .unwrap();
    let receipt = crate::tool::CURRENT_PRINCIPAL_ID
        .scope(
            parent.initiating_principal_id.clone(),
            invoke(
                runtime,
                &parent,
                "amendment-schedule",
                "schedule_tx",
                json!({
                    "operations": [{
                        "op": "spawn", "client_id": "hourly-research",
                        "intent": "Keep the existing research cycle",
                        "delay_seconds": 3600, "every_seconds": 3600,
                        "lifetime": "durable",
                        "objective": {"mode": "existing", "objective_id": objective.id}
                    }],
                    "group": {"policy": "all"}
                }),
            ),
        )
        .await;
    let schedules: Vec<ScheduleRecord> =
        serde_json::from_value(receipt["operations"].clone()).unwrap();
    assert_eq!(schedules.len(), 1);
    // Compare durable snapshots, not the human-facing tool receipt's rounded
    // timestamps, when proving that routing did not rewrite the Schedule.
    let schedule = runtime
        .inner
        .store
        .get_schedule(&schedules[0].id)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        runtime
            .inner
            .store
            .update_thread(
                &parent.id,
                parent.revision,
                None,
                Some(ThreadLifecycle::Completed),
                Some("Original schedule installed"),
                None,
                None,
                None,
            )
            .await
            .unwrap(),
        ThreadMutation::Updated(_)
    ));
    let waiting = runtime.get_objective(&objective.id).await.unwrap().unwrap();
    assert!(matches!(
        waiting.wait_condition,
        Some(ObjectiveWaitCondition::ThreadGroup { .. })
    ));
    let source = Event::new(
        "amendment-user-message".into(),
        runtime.identity().principal_id.clone(),
        crate::event::TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        json!({
            "context_id": waiting.context_id,
            "session_id": waiting.coordinator_session_id,
            "principal_id": runtime.identity().principal_id,
            "text": "Include original evidence and regression checks; keep the existing schedule."
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    runtime.inner.store.append(source.clone()).await.unwrap();
    (waiting, schedule, source)
}

async fn assert_objective_amendment_routes(dispatch: &str) {
    let client = Arc::new(AmendmentClient {
        calls: AtomicUsize::new(0),
    });
    let (_file, runtime) = fixture_with_client(client.clone()).await;
    let (waiting, schedule, source) = waiting_amendment_fixture(&runtime).await;
    if dispatch != "startup" {
        runtime.start().await.unwrap();
    }
    let mut replies = runtime.subscribe("chat/reply", 8);
    // A separate bus models a committed amendment whose immediate notify was
    // lost; the normal live reconciler must deliver that exact persisted Signal.
    let supervisor = if dispatch == "lost-notify" {
        Arc::new(ObjectiveSupervisor::new(
            runtime.inner.store.clone(),
            runtime.inner.store.clone(),
            Arc::new(InMemoryEventBus::new()),
            Arc::new(ObjectiveEvaluationRegistry::default()),
            Arc::new(crate::timer::TimerEngine::new(runtime.inner.store.clone())),
            std::time::Duration::from_secs(60),
        ))
    } else {
        runtime.inner.objective_supervisor.clone()
    };
    assert!(matches!(
        supervisor
            .amend_from_dialogue(
                &waiting.id,
                waiting.revision,
                "AMENDED: include original evidence and regression checks",
                "The owner clarified the existing objective",
                &source,
                &runtime.identity().principal_id,
            )
            .await
            .unwrap(),
        ObjectiveMutation::Updated(_)
    ));
    if dispatch == "startup" {
        runtime.start().await.unwrap();
    } else if dispatch == "lost-notify" {
        assert_eq!(
            runtime
                .inner
                .orchestrator
                .reconcile_runnable_pending_thread_signals()
                .await
                .unwrap(),
            1
        );
    }
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .expect("a committed objective amendment must reach the live model router")
        .unwrap();
    assert_eq!(
        reply.payload["text"],
        "Amended contract read; existing scheduled work remains pending."
    );
    let root = objective_primary_execution_root_id(&waiting.id, waiting.generation);
    let activations = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let activations = runtime
                .inner
                .store
                .list_thread_activations_by_root(&waiting.context_id, &root)
                .await
                .unwrap();
            if activations.len() == 1 && activations[0].status == ThreadActivationStatus::Succeeded
            {
                break activations;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the amendment Activation must settle once");
    let signals = runtime
        .inner
        .store
        .list_activation_signals(&activations[0].id)
        .await
        .unwrap();
    assert_eq!(signals.len(), 1);
    assert_eq!(signals[0].status, ThreadSignalStatus::Acknowledged);
    assert_eq!(signals[0].kind, "chat/objective_amended");
    assert_eq!(client.calls.load(Ordering::SeqCst), 1);
    let current = runtime.get_objective(&waiting.id).await.unwrap().unwrap();
    assert_eq!(current.status, ObjectiveStatus::Active);
    assert_eq!(current.generation, waiting.generation);
    assert_eq!(current.wait_condition, waiting.wait_condition);
    assert_eq!(
        runtime
            .inner
            .store
            .get_schedule(&schedule.id)
            .await
            .unwrap()
            .unwrap(),
        schedule
    );
    assert_eq!(
        runtime
            .inner
            .store
            .get_thread(&schedule.thread_id)
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        ThreadLifecycle::Open
    );
    assert_eq!(
        runtime
            .inner
            .orchestrator
            .reconcile_runnable_pending_thread_signals()
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn objective_amendment_reaches_the_live_router_without_replacing_scheduled_children() {
    assert_objective_amendment_routes("live").await;
}

#[tokio::test]
async fn objective_amendment_lost_notify_is_reconciled_without_restart() {
    assert_objective_amendment_routes("lost-notify").await;
}

#[tokio::test]
async fn objective_amendment_is_recovered_from_its_committed_signal_at_startup() {
    assert_objective_amendment_routes("startup").await;
}

async fn assert_directed_interrupt_chain(with_infer: bool) {
    let _ = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::WARN)
        .with_test_writer()
        .try_init();
    let client = Arc::new(ScriptedInterruptClient {
        responses: Default::default(),
        receipt_started: Default::default(),
        receipt_release: Default::default(),
    });
    let mut config = AppConfig::default();
    // The production heartbeat interval is one third of the lease. Exercise
    // real three-second ticks against SQLite's worker and wall-clock expiry,
    // rather than pausing only Tokio time and polling IO with that clock frozen.
    config.orchestrator.objective_evaluation_lease_secs = 9;
    let (_file, runtime) = fixture_with_config(client.clone(), config).await;
    let parent = runtime
        .inner
        .store
        .ensure_thread(thread(&runtime, "original-planner"))
        .await
        .unwrap();
    let objective = runtime
        .inner
        .store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "live-interrupt-objective".into(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            coordinator_session_id: parent.session_id.clone(),
            delivery_session_id: parent.session_id.clone(),
            parent_objective_id: None,
            source_event_id: "live-objective-source".into(),
            initiating_principal_id: None,
            stated_objective: "four verified results".into(),
            token_budget: None,
        })
        .await
        .unwrap();
    let args = json!({"operations":(0..4).map(|i| json!({"op":"spawn","client_id":format!("child-{i}"),"intent":format!("verify part {i}"),"delay_seconds":3600,"lifetime":"durable","objective":{"mode":"existing","objective_id":objective.id}})).collect::<Vec<_>>(),"group":{"policy":"all"}});
    let receipt = invoke(
        &runtime,
        &parent,
        "live-spawn-original",
        "schedule_tx",
        args.clone(),
    )
    .await;
    let schedules: Vec<ScheduleRecord> =
        serde_json::from_value(receipt["operations"].clone()).unwrap();
    let call = |id: String, name: &str, args: Value| Response {
        content: String::new(),
        tool_calls: vec![ToolCallRepr {
            id,
            r#type: "function".into(),
            func_name: name.into(),
            arguments: args.to_string(),
        }],
    };
    if with_infer {
        client.responses.lock().unwrap().push_back(call(
            "live-infer".into(),
            "eval",
            json!({"program":"(eval (infer (add 20 22)))"}),
        ));
        client.responses.lock().unwrap().push_back(Response {
            content: "42".into(),
            tool_calls: vec![],
        });
    }
    for (index, schedule) in schedules.iter().enumerate() {
        client.responses.lock().unwrap().push_back(call(format!("live-cancel-{index}"), "thread_control", json!({"thread_id":schedule.thread_id,"expected_revision":1,"action":"cancel","reason":"user requested replacement"})));
    }
    client.responses.lock().unwrap().push_back(call(
        "live-replacement".into(),
        "schedule_tx",
        args,
    ));
    if with_infer {
        client.responses.lock().unwrap().push_back(call(
            "forbidden-receipt-control".into(), "thread_control",
            json!({"thread_id":parent.id,"expected_revision":1,"action":"cancel","reason":"must never execute during receipt-only response"}),
        ));
        let mut responses = client.responses.lock().unwrap();
        let index = responses.len() - 1;
        responses.insert(
            index,
            Response {
                content: "simulate-receipt-overflow".into(),
                tool_calls: vec![],
            },
        );
    }
    client.responses.lock().unwrap().push_back(Response {
        content: "The four replacement workers are scheduled; their results are still pending."
            .into(),
        tool_calls: vec![],
    });
    runtime.start().await.unwrap();
    let mut outputs = runtime.subscribe("chat/tool_output", 32);
    let mut replies = runtime.subscribe("chat/reply", 8);
    let ingress = runtime
        .session(&parent.session_id)
        .send_as_principal_with_options(
            "Cancel the four old children and create four replacements",
            "User",
            runtime.identity().principal_id.clone(),
            Some("live-steering-message".into()),
            SessionMessageOptions {
                response_annotations: None,
                input_destination: Some(crate::steering::InputDestination::Objective {
                    objective_id: objective.id.clone(),
                    generation: objective.generation,
                    reply_to_request_id: None,
                }),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mut dependency_id = None;
    let mut replacement_receipt = None;
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let output = outputs.recv().await.unwrap();
            let call_id = output.payload.get("tool_call_id").and_then(Value::as_str).unwrap_or_default();
            if !call_id.starts_with("live-") { continue; }
            assert_eq!(output.payload.get("tool_status").and_then(Value::as_str), Some("success"), "{:?}", output.payload);
            if call_id == "live-infer" {
                assert_eq!(output.payload.get("text").and_then(Value::as_str), Some("42"), "nested infer must return its real typed result: {:?}", output.payload);
                let children = runtime.inner.store.list_context_threads(&parent.context_id, true).await.unwrap();
                let child = children.iter().find(|child| child.executor_kind == "plan_infer").expect("the test must traverse the durable infer child path");
                assert_eq!(child.lifecycle, ThreadLifecycle::Completed);
                let plan = runtime.inner.store.get_plan_execution(child.executor_id.as_deref().unwrap()).await.unwrap().unwrap();
                assert_eq!(plan.status, PlanExecutionStatus::Succeeded);
                assert_eq!(plan.result_json, Some(json!(42)));
                assert_eq!(plan.objective_id.as_deref(), Some(objective.id.as_str()));
            }
            if dependency_id.is_none() {
                assert_eq!(output.payload.get("trigger_event_id").and_then(Value::as_str), Some(ingress.event_id.as_str()), "the scripted response must be caused by the directed user input");
            }
            let exact = output.payload.get("objective_pending_dependency_id").and_then(Value::as_str).unwrap_or_else(|| panic!("every real tool output must preserve the interrupt wait fence: {:?}", output.payload)).to_string();
            if let Some(expected) = &dependency_id { assert_eq!(expected, &exact); }
            dependency_id = Some(exact);
            if call_id == "live-replacement" { replacement_receipt = Some(output); break; }
        }
    }).await.expect("the directed interrupt must finish cancellation and create replacement work without another user message");
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        client.receipt_started.notified(),
    )
    .await
    .unwrap();
    let replacement_receipt = replacement_receipt.unwrap();
    let supervisor = &runtime.inner.objective_supervisor;
    let receipt_dependency = supervisor
        .schedule_receipt_dependency(&replacement_receipt)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(
        Some(&receipt_dependency),
        dependency_id.as_ref(),
        "receipt liveness is not ordinary authority over the replacement wait"
    );
    for (key, value) in [
        ("objective_evaluation_id", json!("stale-evaluation")),
        ("attempt_id", json!("another-producer")),
        ("thread_id", json!("another-thread")),
        (
            "text",
            json!(
                "{\"status\":\"committed\",\"thread_groups\":[{\"group_id\":\"another-group\"}]}"
            ),
        ),
    ] {
        let mut forged = replacement_receipt.clone();
        forged.payload.insert(key.into(), value);
        assert!(
            supervisor
                .schedule_receipt_dependency(&forged)
                .await
                .unwrap()
                .is_none(),
            "{key}"
        );
    }
    // Hold the real model response across three heartbeat intervals. The
    // receipt must stay alive without broadening its old execution authority.
    let held = runtime.get_objective(&objective.id).await.unwrap().unwrap();
    let evaluation_id = held
        .active_evaluation_id
        .expect("receipt owns an Evaluation");
    let mut previous_expiry = held
        .evaluation_lease_expires_at
        .expect("receipt has a lease");
    for round in 1..=3 {
        previous_expiry = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let current = runtime
                    .inner
                    .store
                    .get_objective(&objective.id)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(current.generation, objective.generation);
                assert_eq!(
                    current.active_evaluation_id.as_deref(),
                    Some(evaluation_id.as_str())
                );
                let expires_at = current
                    .evaluation_lease_expires_at
                    .expect("receipt retains its lease");
                if expires_at > previous_expiry {
                    break expires_at;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!("receipt heartbeat {round}/3 did not durably renew Evaluation {evaluation_id}")
        });
    }
    client.receipt_release.notify_one();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("a committed replacement wait must allow the parent to explain the arrangement")
        .unwrap();
    assert!(reply.payload["text"]
        .as_str()
        .unwrap()
        .contains("replacement workers"));
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if runtime
                .inner
                .store
                .get_objective(&objective.id)
                .await
                .unwrap()
                .unwrap()
                .active_evaluation_id
                .is_none()
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect(
        "the final receipt must release the Objective Evaluation without waiting for lease expiry",
    );
    assert!(
        supervisor
            .schedule_receipt_dependency(&replacement_receipt)
            .await
            .unwrap()
            .is_none(),
        "a delivered receipt cannot revive the completed Evaluation"
    );
    assert!(
        !runtime
            .inner
            .store
            .query(QueryFilter {
                context_id: Some(parent.context_id.clone()),
                topic: Some("chat/tool_output".into()),
                ..Default::default()
            })
            .await
            .unwrap()
            .iter()
            .any(|event| event.payload["tool_call_id"] == "forbidden-receipt-control"),
        "forbidden receipt-only control must fail before tool execution"
    );
    for schedule in schedules {
        assert_eq!(
            runtime
                .inner
                .store
                .get_thread(&schedule.thread_id)
                .await
                .unwrap()
                .unwrap()
                .lifecycle,
            ThreadLifecycle::Cancelled
        );
    }
    let old_group = runtime
        .inner
        .store
        .get_thread_group(receipt["thread_groups"][0]["group_id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(old_group.terminal_count, 4);
    let current = runtime
        .inner
        .store
        .get_objective(&objective.id)
        .await
        .unwrap()
        .unwrap();
    let Some(ObjectiveWaitCondition::ThreadGroup { group_id }) = current.wait_condition else {
        panic!("replacement group must be installed")
    };
    assert_ne!(group_id, old_group.id);
    let replacement = runtime
        .inner
        .store
        .get_thread_group(&group_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(replacement.required_count, 4);
    assert_eq!(replacement.terminal_count, 0);
    assert!(
        runtime
            .inner
            .store
            .get_thread_by_root(&ingress.event_id)
            .await
            .unwrap()
            .is_none(),
        "directed steering must not create a duplicate DialogueTurn"
    );
}

fn thread(runtime: &MorphzRuntime, id: &str) -> NewThread {
    NewThread {
        response_annotations: crate::response_annotations::Protocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: id.into(),
        agent_id: runtime.identity().agent_id.clone(),
        context_id: runtime.identity().context_id.clone(),
        session_id: "session-cancel-chain".into(),
        initiating_principal_id: None,
        root_turn_id: format!("root-{id}"),
        kind: ThreadKind::Execution,
        executor_kind: "self".into(),
        executor_id: None,
        target_id: None,
        supervision: ThreadSupervision::runtime("fixture"),
    }
}

async fn invoke(
    runtime: &MorphzRuntime,
    parent: &ThreadRecord,
    activation: &str,
    tool: &str,
    args: Value,
) -> Value {
    try_invoke(runtime, parent, activation, tool, args)
        .await
        .unwrap()
}

async fn try_invoke(
    runtime: &MorphzRuntime,
    parent: &ThreadRecord,
    activation: &str,
    tool: &str,
    args: Value,
) -> Result<Value, RuntimeError> {
    let route = ToolCausalRoute {
        thread_id: parent.id.clone(),
        root_turn_id: parent.root_turn_id.clone(),
        activation_id: activation.into(),
        model_attempt_id: None,
        trigger_event_id: "fixture-trigger".into(),
        trigger_sequence: 1,
    };
    let tool = runtime.inner.registry.get(tool).unwrap();
    let output = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            CURRENT_SESSION_ID.scope(
                parent.session_id.clone(),
                CURRENT_ATTEMPT_ID.scope(
                    activation.into(),
                    CURRENT_CAUSAL_ROUTE.scope(Some(route), tool.execute(&args.to_string())),
                ),
            ),
        )
        .await?;
    Ok(serde_json::from_str(&output)?)
}

#[tokio::test]
async fn schedule_tx_rejects_contradictions_without_creating_partial_work() {
    let (_file, runtime) = fixture().await;
    let store = &runtime.inner.store;
    let parent = store
        .ensure_thread(thread(&runtime, "parent"))
        .await
        .unwrap();
    let tool = runtime
        .inner
        .registry
        .get("schedule_tx")
        .unwrap()
        .definition();
    let fields = &tool.parameters["properties"]["operations"]["items"]["properties"];
    assert_eq!(
        fields["lifetime"]["enum"],
        json!(["attached", "detached", "durable"])
    );
    assert!(!tool.description.contains("disposable"));
    assert!(tool.description.contains(r#""lifetime":"detached""#));
    for (invalid, hint) in [
        (json!({"lifetime":"durable"}), "create"),
        (
            json!({"lifetime":"durable","objective":{"mode":"current"}}),
            "detached",
        ),
        (
            json!({"lifetime":"disposable","completion":{"required":false}}),
            "detached",
        ),
        (
            json!({"lifetime":"detached","objective":{"mode":"existing","objective_id":"x"}}),
            "durable",
        ),
        (
            json!({"lifetime":"detached","objective":{"mode":"create","stated_objective":"x","completion_criteria":"y"}}),
            "durable",
        ),
        (
            json!({"lifetime":"detached","completion":{"required":false}}),
            "completion.required",
        ),
    ] {
        let mut child = json!({"op":"spawn","intent":"reject this sibling","client_id":"bad"});
        child
            .as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        let args = json!({"operations":[
            {"op":"spawn","lifetime":"detached","intent":"must not start","client_id":"first"},
            child
        ]});
        let error = try_invoke(&runtime, &parent, "invalid", "schedule_tx", args)
            .await
            .unwrap_err();
        assert!(error.to_string().contains(hint), "{error}");
    }
    let args = json!({"operations":[{"op":"spawn","intent":"independent","lifetime":"detached"}],"group":{"policy":"all"}});
    let err = try_invoke(&runtime, &parent, "bad-group", "schedule_tx", args)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("omit group"));
    assert!(store.list_schedules(None, None).await.unwrap().is_empty());
}

#[tokio::test]
async fn schedule_tx_detached_replay_inspection_and_cancellation_are_independent() {
    let (_file, runtime) = fixture().await;
    let store = &runtime.inner.store;
    let mut owner = thread(&runtime, "parent");
    owner.initiating_principal_id = Some(runtime.identity().principal_id.clone());
    owner.model_alias = Some("fixture-model".into());
    owner.reasoning_effort = Some("high".into());
    let parent = store.ensure_thread(owner).await.unwrap();
    let args = json!({"operations":[
        {"op":"spawn","lifetime":"attached","client_id":"joined","intent":"join","delay_seconds":300},
        {"op":"spawn","lifetime":"detached","client_id":"independent","intent":"run after","after":["$joined"],"delay_seconds":300}
    ]});
    let created = invoke(&runtime, &parent, "mixed", "schedule_tx", args.clone()).await;
    let replay = invoke(&runtime, &parent, "mixed", "schedule_tx", args).await;
    assert_eq!(created["created_thread_ids"], replay["created_thread_ids"]);
    assert_eq!(store.list_schedules(None, None).await.unwrap().len(), 2);
    let ids = &created["created_thread_ids"];
    assert_eq!(
        created["thread_groups"][0]["member_thread_ids"],
        json!([ids[0]])
    );
    assert_eq!(created["detached_thread_ids"], json!([ids[1]]));
    assert_eq!(created["created_objective_ids"], json!([]));
    let schedule = &created["operations"][1];
    assert_eq!(schedule["dependency_thread_ids"], json!([ids[0]]));
    let child = store
        .get_thread(ids[1].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        child.initiating_principal_id,
        parent.initiating_principal_id
    );
    assert_eq!(child.model_alias, parent.model_alias);
    assert_eq!(child.reasoning_effort, parent.reasoning_effort);
    assert_eq!(child.supervision, ThreadSupervision::detached("mixed"));
    let inspect = json!({"op":"inspect","schedule_id":schedule["id"]});
    let view = invoke(
        &runtime,
        &parent,
        "inspect",
        "schedule_tx",
        json!({"operations":[inspect]}),
    )
    .await;
    assert_eq!(view["thread"]["supervision"]["lifetime"], "detached");
    let cancel = json!({"action":"cancel","thread_id":child.id,"expected_revision":child.revision,"reason":"cancel the independent work"});
    let receipt = invoke(&runtime, &parent, "cancel", "thread_control", cancel).await;
    assert_eq!(receipt["thread"]["supervision"]["lifetime"], "detached");
    assert_eq!(receipt["thread"]["lifecycle"], "cancelled");
    assert_eq!(
        store
            .get_schedule(schedule["id"].as_str().unwrap())
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Cancelled
    );
    assert_eq!(
        store
            .get_thread_group(created["thread_groups"][0]["group_id"].as_str().unwrap())
            .await
            .unwrap()
            .unwrap()
            .status,
        ThreadGroupStatus::Open
    );
}

#[tokio::test]
async fn schedule_tx_detached_parent_finishes_before_single_session_delivery() {
    #[derive(Default)]
    struct Background {
        parents: AtomicUsize,
        children: AtomicUsize,
        release: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl Client for Background {
        async fn create_completion(
            &self,
            messages: Vec<Message>,
            tools: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            let text = messages
                .iter()
                .map(crate::llm::model_visible_message_text)
                .collect::<Vec<_>>()
                .join("\n");
            let current = text.rsplit("(evaluate ").next().unwrap();
            if current.contains("(root-kind chat/schedule_due)") {
                assert!(current.contains("DETACHED_REPORT"));
                assert_eq!(self.children.fetch_add(1, Ordering::SeqCst), 0);
                self.release.notified().await;
                return Ok(Response {
                    content: "independent result".into(),
                    tool_calls: vec![],
                });
            }
            match self.parents.fetch_add(1, Ordering::SeqCst) {
                0 => {
                    let def = tools.iter().find(|t| t.name == "schedule_tx").unwrap();
                    assert!(def.description.contains("detached"));
                    let args = json!({"operations":[{"op":"spawn","lifetime":"detached","intent":"DETACHED_REPORT"}]});
                    Ok(Response {
                        content: String::new(),
                        tool_calls: vec![ToolCallRepr {
                            id: "schedule-background".into(),
                            r#type: "function".into(),
                            func_name: "schedule_tx".into(),
                            arguments: args.to_string(),
                        }],
                    })
                }
                1 => Ok(Response {
                    content: "accepted".into(),
                    tool_calls: vec![],
                }),
                _ => panic!("unexpected parent wake or extra model delivery"),
            }
        }
    }
    let client = Arc::new(Background::default());
    let (_file, runtime) = fixture_with_client(client.clone()).await;
    runtime.start().await.unwrap();
    let session = "session-cancel-chain";
    let mut replies = runtime.subscribe("chat/reply", 8);
    let input = runtime
        .session(session)
        .send(
            "Acknowledge now and report later",
            "User",
            Some("background".into()),
        )
        .await
        .unwrap();
    let timeout = std::time::Duration::from_secs(15);
    let ack = tokio::time::timeout(timeout, replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ack.payload["text"], "accepted");
    let parent = runtime
        .session_thread_by_root(session, &input.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(parent.lifecycle, ThreadLifecycle::Completed);
    let schedules = runtime
        .inner
        .store
        .list_schedules(None, None)
        .await
        .unwrap();
    assert_eq!(schedules.len(), 1);
    assert_eq!(schedules[0].source_turn_id, input.event_id);
    let id = &schedules[0].thread_id;
    let child = runtime
        .session_thread_by_id(session, id)
        .await
        .unwrap()
        .unwrap();
    assert!(child.supervision.is_detached());
    assert_eq!(child.lifecycle, ThreadLifecycle::Open);
    assert_eq!(
        child.initiating_principal_id,
        parent.initiating_principal_id
    );
    client.release.notify_one();
    let result = tokio::time::timeout(timeout, replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.payload["session_id"], session);
    assert_eq!(result.payload["text"], "independent result");
    assert_eq!(result.payload["covers"], json!([id]));
    let settled = runtime
        .session_thread_by_id(session, id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(settled.delivery_status, DeliveryStatus::Delivered);
    assert_eq!(
        settled.delivery_event_id.as_deref(),
        Some(result.id.as_str())
    );
    assert_eq!(
        result.payload["result_event_ids"],
        json!([settled.result_event_id])
    );
    assert!(
        matches!(runtime.session_thread_input_source(session,id).await.unwrap().unwrap().source,
        Some(ThreadInputSource::Input{input_event,..}) if input_event.id==input.event_id)
    );
    // Delivery owns its own idempotency key, but Desktop must be able to
    // authorize the originating Human on a page without the original input.
    assert_ne!(result.id, input.event_id);
    assert_eq!(result.payload["root_turn_id"], result.id);
    let source = runtime.session_event_input(session, &result).await.unwrap();
    assert_eq!(
        source.as_ref().map(|event| &event.id),
        Some(&input.event_id)
    );
    assert_eq!(
        runtime
            .session_root_input(session, &result.id)
            .await
            .unwrap()
            .map(|event| event.id),
        Some(input.event_id.clone())
    );
    let page = runtime
        .query_session_timeline(session, None, 1)
        .await
        .unwrap();
    let visible = page
        .iter()
        .find(|entry| entry.event.id == result.id)
        .unwrap();
    assert_eq!(
        visible.input_event.as_ref().map(|e| &e.id),
        Some(&input.event_id)
    );
    assert_eq!(visible.root_turn_id, result.id);
    for (key, bad) in [
        ("principal_id", json!("another-principal")),
        ("session_id", json!("another-session")),
        ("context_id", json!("another-context")),
        ("covers", json!([id, id])),
        ("covers", json!([parent.id])),
        ("result_event_ids", json!(["unknown-result"])),
    ] {
        let mut invalid = result.clone();
        invalid.payload.insert(key.to_owned(), bad);
        assert!(
            runtime
                .session_event_input(session, &invalid)
                .await
                .unwrap()
                .is_none(),
            "{key}"
        );
    }
    let mut invalid = result.clone();
    invalid.id = "other-reply".into();
    assert!(runtime
        .session_event_input(session, &invalid)
        .await
        .unwrap()
        .is_none());
    assert_eq!(client.parents.load(Ordering::SeqCst), 2);
    assert_eq!(client.children.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn schedule_tx_detached_survives_restart_without_parent_or_user_wake() {
    detached_restart(false).await;
}

#[tokio::test]
#[ignore = "requires MORPHZ_TEST_POSTGRES_URL and a private schema"]
async fn postgres_schedule_tx_detached_restart() {
    super::tests::isolated_storage_builder_case(
        "runtime::scheduler_lifecycle_tests::postgres_schedule_tx_detached_restart",
        "detached-restart",
    )
    .await;
}

pub(super) async fn detached_restart(postgres: bool) {
    struct Recovered(AtomicUsize);
    #[async_trait::async_trait]
    impl Client for Recovered {
        async fn create_completion(
            &self,
            messages: Vec<Message>,
            _: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            let text = messages
                .iter()
                .map(crate::llm::model_visible_message_text)
                .collect::<Vec<_>>()
                .join("\n");
            assert!(text.contains("RESUME_DETACHED"));
            assert_eq!(self.0.fetch_add(1, Ordering::SeqCst), 0);
            Ok(Response {
                content: "recovered report".into(),
                tool_calls: vec![],
            })
        }
    }
    // Persist the plan with no running dispatcher. Only the reopened Runtime
    // can claim it and deliver it, without a new input or a live parent.
    let mut config = AppConfig::default();
    config.orchestrator.session_posture.enabled = false;
    if postgres {
        config.storage.backend = StorageBackend::Postgres;
        config.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
    }
    let client = Arc::new(Recovered(AtomicUsize::new(0)));
    let (file, first) = fixture_with_config(client.clone(), config.clone()).await;
    let mut owner = thread(&first, "old-parent");
    owner.initiating_principal_id = Some(first.identity().principal_id.clone());
    let parent = first.inner.store.ensure_thread(owner).await.unwrap();
    let args =
        json!({"operations":[{"op":"spawn","lifetime":"detached","intent":"RESUME_DETACHED"}]});
    let receipt = invoke(&first, &parent, "durable-origin", "schedule_tx", args).await;
    let child_id = receipt["created_thread_ids"][0].as_str().unwrap();
    assert_eq!(receipt["thread_groups"], json!([]));
    assert_eq!(receipt["created_objective_ids"], json!([]));
    let schedule: ScheduleRecord =
        serde_json::from_value(receipt["operations"][0].clone()).unwrap();
    let timer = first
        .inner
        .store
        .get_runtime_timer(&schedule.timer().id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(timer.owner_id, schedule.id);
    assert_eq!(timer.generation, schedule.revision);
    assert_eq!(timer.status, RuntimeTimerStatus::Pending);
    drop(first);
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(file.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "recovered report");
    assert_eq!(reply.payload["covers"], json!([child_id]));
    let store = &runtime.inner.store;
    let child = store.get_thread(child_id).await.unwrap().unwrap();
    assert_eq!(
        child.supervision,
        ThreadSupervision::detached("durable-origin")
    );
    // invoke() supplied a causal route but no persisted parent Evaluation.
    // This must neither block delivery nor mint any request-level authority.
    let activation = store
        .get_first_thread_activation_by_root(&child.context_id, &child.root_turn_id)
        .await
        .unwrap()
        .unwrap();
    let preset =
        crate::permission::RequestPermissions::resolve(&runtime.inner.context_engine, &activation)
            .await
            .unwrap();
    assert!(preset.mode.is_none() && preset.roots.is_none());
    assert_eq!(child.delivery_status, DeliveryStatus::Delivered);
    assert!(store
        .next_pending_thread_signal(&parent.id)
        .await
        .unwrap()
        .is_none());
    runtime.inner.thread_scheduler.recover().await.unwrap();
    assert!(store
        .next_pending_thread_signal(child_id)
        .await
        .unwrap()
        .is_none());
    assert_eq!(client.0.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn registered_thread_control_is_visible_and_executable_by_the_model() {
    let (_file, runtime) = fixture().await;
    runtime
        .inner
        .store
        .ensure_thread(thread(&runtime, "model-child"))
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime
        .session("session-cancel-chain")
        .send(
            "Cancel the pending child",
            "User",
            Some("cancel-child-message".into()),
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        runtime
            .inner
            .store
            .get_thread("model-child")
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        ThreadLifecycle::Cancelled
    );
    assert_eq!(
        runtime
            .inner
            .store
            .get_thread_outcome("model-child")
            .await
            .unwrap()
            .unwrap()
            .terminal_kind,
        ThreadLifecycle::Cancelled
    );
}

#[tokio::test]
async fn four_unstarted_children_cancel_completely_and_can_be_replaced_after_reopen() {
    let (file, runtime) = fixture().await;
    let parent = runtime
        .inner
        .store
        .ensure_thread(thread(&runtime, "parent"))
        .await
        .unwrap();
    let spawn = || json!({"operations": (0..4).map(|i| json!({"op":"spawn","client_id":format!("child-{i}"),"intent":format!("pending child {i}"),"delay_seconds":3600,"lifetime":"durable","objective":{"mode":"create","intent":"complete the replacement work","completion_criteria":"all four outputs verified"}})).collect::<Vec<_>>(), "group":{"policy":"all"}});
    // One explicit Objective binding for a shared group, rather than four
    // unrelated Objectives with coincidentally equal wording.
    let objective = runtime
        .inner
        .store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "cancel-chain-objective".into(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            coordinator_session_id: parent.session_id.clone(),
            delivery_session_id: parent.session_id.clone(),
            parent_objective_id: None,
            source_event_id: "fixture-objective".into(),
            initiating_principal_id: None,
            stated_objective: "four verified results".into(),
            token_budget: None,
        })
        .await
        .unwrap();
    let mut args = spawn();
    for op in args["operations"].as_array_mut().unwrap() {
        op["objective"] = json!({"mode":"existing","objective_id":objective.id});
    }
    let receipt = invoke(
        &runtime,
        &parent,
        "spawn-original",
        "schedule_tx",
        args.clone(),
    )
    .await;
    assert_eq!(receipt["status"], "committed");
    let schedules: Vec<ScheduleRecord> =
        serde_json::from_value(receipt["operations"].clone()).unwrap();
    assert_eq!(schedules.len(), 4);
    let group_id = receipt["thread_groups"][0]["group_id"].as_str().unwrap();
    let waiting = runtime
        .inner
        .store
        .get_objective(&objective.id)
        .await
        .unwrap()
        .unwrap();
    assert!(waiting.wait_condition.is_some());
    let dependency = runtime
        .inner
        .store
        .list_scheduler_dependencies(SchedulerDependencyFilter {
            owner_kind: Some(SchedulerDependencyOwnerKind::Objective),
            owner_id: Some(objective.id.clone()),
            status: Some(SchedulerDependencyStatus::Pending),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let evaluation_id = "cancel-chain-interrupt";
    assert!(matches!(
        runtime
            .inner
            .store
            .claim_objective_interrupt_evaluation(
                &objective.id,
                waiting.revision,
                evaluation_id,
                chrono::Utc::now() + chrono::Duration::minutes(2),
                &dependency.id
            )
            .await
            .unwrap(),
        ObjectiveMutation::Updated(_)
    ));
    for schedule in &schedules {
        let timer_only = invoke(&runtime, &parent, "cancel-timer", "schedule_tx", json!({"operations":[{"op":"cancel","schedule_id":schedule.id,"expected_revision":schedule.revision}]})).await;
        assert_eq!(timer_only["scope"], "schedule");
        assert_eq!(timer_only["thread"]["lifecycle"], "open");
        assert!(timer_only["guidance"]
            .as_str()
            .unwrap()
            .contains("NOT cancelled"));
        let child = runtime
            .inner
            .store
            .get_thread(&schedule.thread_id)
            .await
            .unwrap()
            .unwrap();
        let args = json!({"thread_id":child.id,"expected_revision":child.revision,"action":"cancel","reason":"replace all four children"});
        let closed = invoke(
            &runtime,
            &parent,
            "cancel-work",
            "thread_control",
            args.clone(),
        )
        .await;
        assert_eq!(closed["thread"]["lifecycle"], "cancelled");
        let retry = invoke(
            &runtime,
            &parent,
            "cancel-work-replay",
            "thread_control",
            args,
        )
        .await;
        assert_eq!(retry["status"], "revision_conflict");
    }
    let group = runtime
        .inner
        .store
        .get_thread_group(group_id)
        .await
        .unwrap()
        .unwrap();
    assert!(group.status.is_terminal());
    assert_eq!(group.terminal_count, 4);
    assert_eq!(group.successful_count, 0);
    assert_eq!(
        runtime
            .inner
            .store
            .query(QueryFilter {
                event_id: group.barrier_event_id.clone(),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    let ready = runtime
        .inner
        .store
        .get_objective(&objective.id)
        .await
        .unwrap()
        .unwrap();
    assert!(ready.wait_condition.is_none());
    assert!(
        matches!(
            runtime
                .inner
                .store
                .renew_objective_interrupt_evaluation(
                    &objective.id,
                    evaluation_id,
                    chrono::Utc::now() + chrono::Duration::minutes(2),
                    &dependency.id
                )
                .await
                .unwrap(),
            ObjectiveMutation::Updated(_)
        ),
        "the same interrupt may continue after the exact group has settled"
    );
    for op in args["operations"].as_array_mut().unwrap() {
        op["delay_seconds"] = json!(0);
    }
    let replacement = invoke(&runtime, &parent, "spawn-replacement", "schedule_tx", args).await;
    assert_eq!(
        replacement["created_thread_ids"].as_array().unwrap().len(),
        4
    );
    drop(runtime);
    let reopened = Arc::new(
        crate::memory::sqlite::SqliteStore::new(&file.path().to_string_lossy())
            .await
            .unwrap(),
    );
    for schedule in &schedules {
        assert_eq!(
            reopened
                .get_thread(&schedule.thread_id)
                .await
                .unwrap()
                .unwrap()
                .lifecycle,
            ThreadLifecycle::Cancelled
        );
        assert_eq!(
            reopened
                .get_schedule(&schedule.id)
                .await
                .unwrap()
                .unwrap()
                .status,
            ScheduleStatus::Cancelled
        );
        assert_eq!(
            reopened
                .get_thread_outcome(&schedule.thread_id)
                .await
                .unwrap()
                .unwrap()
                .terminal_kind,
            ThreadLifecycle::Cancelled
        );
    }
    assert_eq!(
        reopened
            .get_thread_group(group_id)
            .await
            .unwrap()
            .unwrap()
            .terminal_count,
        4
    );
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let timers = Arc::new(crate::timer::TimerEngine::new(reopened.clone()));
    let scheduler = Arc::new(crate::tool::ThreadScheduler::new(
        bus,
        reopened.clone(),
        reopened.clone(),
        timers.clone(),
    ));
    scheduler.register_timer_handler().unwrap();
    scheduler.recover().await.unwrap();
    assert_eq!(
        timers.dispatch_due_once().await.unwrap(),
        4,
        "only replacement schedules dispatch after scheduler reconstruction"
    );
    let signals = reopened
        .list_context_thread_signals(&parent.context_id, None)
        .await
        .unwrap();
    for id in replacement["created_thread_ids"].as_array().unwrap() {
        assert_eq!(
            signals
                .iter()
                .filter(|signal| signal.thread_id == id.as_str().unwrap())
                .count(),
            1
        );
    }
    for schedule in &schedules {
        assert!(
            !signals
                .iter()
                .any(|signal| signal.thread_id == schedule.thread_id),
            "cancelled children cannot resurrect on recovery"
        );
    }
    scheduler.recover().await.unwrap();
    assert_eq!(
        timers.dispatch_due_once().await.unwrap(),
        0,
        "recovery must not duplicate dispatch"
    );
}
