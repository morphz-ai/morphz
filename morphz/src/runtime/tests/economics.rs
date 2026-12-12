use super::*;
use crate::context_economics::TaskCosts;

struct ShadowClient {
    calls: AtomicU64,
    incomplete: bool,
    commit: bool,
}

#[async_trait::async_trait]
impl Client for ShadowClient {
    fn model(&self) -> Option<String> {
        Some("meter".into())
    }

    async fn create_completion(
        &self,
        _: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        unreachable!()
    }
    async fn create_completion_measured_stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        _: Option<crate::llm::PromptTokenCount>,
        stream: crate::llm::ModelStreamSender,
    ) -> Result<Response, RuntimeError> {
        assert!(!tools.is_empty());
        if !self.commit || self.calls.load(Ordering::Relaxed) == 0 {
            assert!(messages.iter().any(
                |m| crate::llm::model_visible_message_text(m).contains("unique-metric-prompt")
            ));
        }
        for m in &messages {
            let t = crate::llm::model_visible_message_text(m);
            assert!(!t.contains("context_shadow") && !t.contains("shadow-price-probe"));
        }
        let ordinal = self.calls.fetch_add(1, Ordering::Relaxed);
        stream
            .send(crate::llm::ModelStreamEvent::Usage {
                usage: ModelUsage {
                    input_tokens: Some(1_000_000),
                    cached_input_tokens: Some(500_000),
                    output_tokens: Some(1000),
                    ..Default::default()
                },
            })
            .unwrap();
        if self.incomplete && ordinal == 0 {
            use crate::llm::{ModelFailure, ModelFailureKind, ModelStreamEvent};
            stream
                .send(ModelStreamEvent::ReasoningSummaryDelta {
                    text: "keep working".into(),
                })
                .unwrap();
            stream
                .send(ModelStreamEvent::ReasoningSummaryCompleted)
                .unwrap();
            stream
                .send(ModelStreamEvent::Incomplete {
                    reason: "max_output_tokens".into(),
                })
                .unwrap();
            return Err(Box::new(
                ModelFailure::new(ModelFailureKind::OutputLimit, "limit")
                    .with_provider_code(Some("max_output_tokens".into())),
            ));
        }
        if self.commit && ordinal == 0 {
            return Ok(Response{content:String::new(),tool_calls:vec![ToolCallRepr{
                id:"tx-economics".into(),r#type:"function".into(),func_name:"context_tx".into(),
                arguments: json!({"transaction":"(context-tx (base-version 0) (reason checkpoint) (create note (summary committed-fact)))"}).to_string(),
            }]});
        }
        Ok(text_response("metered"))
    }
}

#[tokio::test]
async fn context_economics_records_only_on_the_side() {
    for (enabled, incomplete, commit) in [
        (false, false, false),
        (true, false, false),
        (false, true, false),
        (true, true, false),
        (false, false, true),
        (true, false, true),
    ] {
        let db = TempSqliteDb::new().unwrap();
        let mut config = AppConfig::default();
        config.usage_pricing.shadow = enabled;
        config.usage_pricing.models.insert(
            "meter".into(),
            crate::config::ModelUsagePrice {
                version: "shadow-price-probe".into(),
                input_per_million: Some(2.),
                cached_input_per_million: Some(1.),
                output_per_million: Some(4.),
                ..Default::default()
            },
        );
        let client = Arc::new(ShadowClient {
            calls: AtomicU64::new(0),
            incomplete,
            commit,
        });
        let runtime = MorphzRuntime::builder(config, client.clone())
            .database_path(db.path().to_string_lossy())
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let context = &runtime.identity().context_id;
        let session = runtime
            .ensure_session(NewSession {
                id: "meter-session".into(),
                context_id: context.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                parent_session_id: None,
                title: "meter".into(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let mut replies = runtime.subscribe("chat/reply", 4);
        let watch = session.watch_task_costs("cost-probe").unwrap();
        let other = session.watch_task_costs("different").unwrap();
        session
            .send(
                "unique-metric-prompt",
                "User-Test",
                Some("cost-probe".into()),
            )
            .await
            .unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply.payload["text"], "metered");
        let expected = 1 + u64::from(incomplete || commit);
        assert_eq!(client.calls.load(Ordering::Relaxed), expected);
        let root = reply.payload["root_turn_id"].as_str().unwrap();
        let events = runtime
            .query_events(QueryFilter {
                session_id: Some(session.id().into()),
                root_turn_id: Some(root.into()),
                topics: vec![
                    "runtime/model_attempt_state".into(),
                    "runtime/model_usage".into(),
                ],
                latest_k: Some(12),
                ..Default::default()
            })
            .await
            .unwrap();
        let mut t = TaskCosts::new(context, session.id(), root);
        for e in &events {
            t.observe(e);
        }
        let state = events
            .iter()
            .find(|e| e.payload.get("state") == Some(&json!("streaming")))
            .unwrap();
        let usage = events
            .iter()
            .find(|e| {
                e.topic == "runtime/model_usage"
                    && e.payload["attempt_id"] == state.payload["attempt_id"]
            })
            .unwrap();
        assert_eq!(usage.payload.get("context_shadow").is_some(), enabled);
        assert_eq!(
            state.payload.get("context_shadow"),
            usage.payload.get("context_shadow")
        );
        assert!(state.sequence < usage.sequence);
        assert_eq!(t.report().attempts, expected);
        assert_eq!(t.report().total().unwrap().1, 1.504 * expected as f64);
        assert_eq!(watch.report().unwrap().total(), t.report().total());
        assert_eq!(t.report().continued, u64::from(incomplete));
        assert_eq!(
            t.report().shadow.insufficient,
            if enabled { expected } else { 0 }
        );
        if incomplete && enabled {
            assert_eq!(
                t.report().subtotals[0].by_phase[&crate::context_economics::Phase::RetryOrRecovery],
                1.504
            );
        }
        if commit {
            let tx = runtime
                .query_events(QueryFilter {
                    session_id: Some(session.id().into()),
                    topic: Some("chat/tool_output".into()),
                    latest_k: Some(2),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(tx.len(), 1);
            let receipt: Value =
                serde_json::from_str(tx[0].payload["text"].as_str().unwrap()).unwrap();
            assert_eq!(receipt["status"], "committed");
            if enabled {
                assert_eq!(
                    t.report().subtotals[0].by_phase
                        [&crate::context_economics::Phase::AfterMaintenance],
                    1.504
                );
            }
        }
        assert!(other.report().is_none());
        let page = runtime
            .model_usage(context, Default::default())
            .await
            .unwrap();
        assert_eq!(page.records[0].context_shadow.is_some(), enabled);
        assert_eq!(
            page.records[0].cost.as_ref().unwrap().pricing_version,
            "shadow-price-probe"
        );
        let mut frozen = page.records[0].clone();
        frozen.price(&Default::default());
        assert_eq!(frozen.cost, page.records[0].cost);
    }
}
