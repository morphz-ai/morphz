use super::*;
use crate::context_tools::ContextTxTool;
use crate::tool::{
    Tool, ToolCausalRoute, CURRENT_CAUSAL_ROUTE, CURRENT_CONTEXT_ID, CURRENT_CONTEXT_VIEW_MANIFEST,
    CURRENT_SESSION_ID,
};

#[tokio::test]
async fn context_tx_recovery_replays_the_commit_before_the_missing_tool_receipt() {
    let (_dir, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let new_engine = || {
        Arc::new(
            ContextEngine::new(store.clone(), OrchestratorConfig::default())
                .with_session_store(store.clone())
                .with_context_store(store.clone()),
        )
    };
    let engine = new_engine();
    let view = ContextViewManifest::context_wide(
        &thread.context_id,
        0,
        activation.trigger_sequence,
        [],
        [],
    );
    let arguments = json!({
        "transaction": "(context-tx (base-version 0) (reason persist) (create frame (fact once)))"
    })
    .to_string();
    let output_id = format!("output_{}_tx", activation.id);
    store
        .append(Event::new(
            format!("call_{}", activation.id),
            "Agent-Morphz".into(),
            TYPE_AGENT_CALL.into(),
            "chat/assistant_call".into(),
            serde_json::from_value(json!({
                "context_id": thread.context_id, "session_id": thread.session_id,
                "thread_id": thread.id, "thread_generation": thread.generation,
                "attempt_id": activation.id, "model_attempt_id": activation.id,
                "activation_id": activation.id, "context_view_manifest": view,
                "tool_calls": [{"id":"tx", "type":"function", "function":{
                    "name":"context_tx", "arguments":arguments
                }}]
            }))
            .unwrap(),
        ))
        .await
        .unwrap();

    // Stop at the exact gap: the real tool durably committed, but the
    // executor has not yet appended its output Event to the owning Thread.
    let tool = ContextTxTool::new(engine.clone());
    let route = ToolCausalRoute {
        thread_id: thread.id.clone(),
        activation_id: activation.id.clone(),
        model_attempt_id: Some(activation.id.clone()),
        root_turn_id: thread.root_turn_id.clone(),
        trigger_event_id: activation.trigger_event_id.clone(),
        trigger_sequence: activation.trigger_sequence,
    };
    let original = CURRENT_CAUSAL_ROUTE
        .scope(
            Some(route),
            CURRENT_CONTEXT_VIEW_MANIFEST.scope(
                Some(Arc::new(view)),
                CURRENT_CONTEXT_ID.scope(
                    thread.context_id.clone(),
                    CURRENT_SESSION_ID.scope(thread.session_id.clone(), tool.execute(&arguments)),
                ),
            ),
        )
        .await
        .unwrap();
    assert!(engine
        .find_event(&thread.context_id, &output_id)
        .await
        .unwrap()
        .is_none());
    assert_eq!(engine.mind_version(&thread.context_id).await.unwrap(), 1);
    drop(tool);
    drop(engine);

    let engine = new_engine();
    let registry = Arc::new(Registry::new());
    registry.register(Arc::new(ContextTxTool::new(engine.clone())));
    let worker = Orchestrator::new_test_with_context_engine(
        Arc::new(InMemoryEventBus::new()),
        store.clone(),
        Some(store.clone()),
        store.clone(),
        Arc::new(NeverCalledClient),
        registry,
        OrchestratorConfig::default(),
        engine.clone(),
        Arc::new(TimerEngine::new(store.clone())),
        None,
    )
    .unwrap();
    worker
        .session_contexts
        .insert(thread.session_id.clone(), thread.context_id.clone());
    Box::pin(worker.run_attempt_inner(&thread.session_id, &activation, false, false, false, None))
        .await
        .unwrap();
    let output = engine
        .find_event(&thread.context_id, &output_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(output.payload["text"], original);
    assert_eq!(output.payload["tool_status"], "success");
    assert_eq!(engine.mind_version(&thread.context_id).await.unwrap(), 1);
}
