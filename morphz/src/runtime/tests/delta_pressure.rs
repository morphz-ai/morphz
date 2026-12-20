use super::*;
use crate::llm::{
    model_visible_message_text, ModelStreamEvent, ModelStreamSender, PromptTokenAccuracy,
    PromptTokenCount,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scenario {
    Headroom,
    NearLimit,
    Critical,
    FirstCritical,
    LateCritical,
    Compact,
    Underestimate,
    Late,
}

/// Exercise the scheduler, assembled messages, committed retirement and
/// next seed. Only the provider's counts and answers are scripted.
struct PressureClient {
    calls: AtomicU64,
    scenario: Scenario,
    requests: std::sync::Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl Client for PressureClient {
    fn model(&self) -> Option<String> {
        Some("pressure-test".into())
    }
    fn prefers_structured_delta_cache_transport(&self, _: Option<&str>) -> bool {
        true
    }
    fn separates_delta_state(&self, _: &str) -> bool {
        true
    }
    async fn count_prompt_tokens(
        &self,
        _: &str,
        messages: &[Message],
        _: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, RuntimeError> {
        let call = self.calls.load(Ordering::SeqCst);
        let text = model_visible_message_text(&messages[1]);
        let continued = text.contains("(context-delta ");
        let compact = messages[1].name.as_deref() == Some(crate::llm::MODEL_APPEND_DELTA_NAME);
        let tokens = match (call, self.scenario, continued) {
            // A media shape change invalidates the previous calibration.
            // The following request can use the new shape's actual usage.
            (0, Scenario::Underestimate, _) => 201_583,
            (1, Scenario::Underestimate, _) => 202_766,
            (2, Scenario::Underestimate, false) => 202_887,
            (2, Scenario::Underestimate, true) => 204_131,
            (0, _, _) => 209_000,
            (1, Scenario::FirstCritical, true) => 229_376,
            (1, _, _) => 211_000,
            (2, Scenario::Compact, true) if !compact => 229_500,
            (2, _, false) => 212_000,
            (2, Scenario::NearLimit, _) => 226_000,
            (2, Scenario::Critical, _) => 229_376,
            (2, Scenario::LateCritical, _) if compact => 229_376,
            (2, Scenario::Late, _) if compact || text.contains("(level warning)") => 226_000,
            (2, _, _) => 213_000,
            _ => 180_000,
        };
        Ok(Some(PromptTokenCount {
            tokens,
            model: "pressure-test".into(),
            accuracy: if self.scenario == Scenario::Underestimate {
                PromptTokenAccuracy::HeuristicEstimate
            } else {
                PromptTokenAccuracy::Exact
            },
            source: "scripted-counter".into(),
            base_estimate_tokens: tokens,
            calibration_key: Some(1),
            calibration_shape: Some(if call == 0 && self.scenario == Scenario::Underestimate {
                2
            } else {
                1
            }),
        }))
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
        _: Vec<ToolDefinition>,
        measured: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, RuntimeError> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        let text = model_visible_message_text(&messages[1]);
        self.requests.lock().unwrap().push(text.clone());
        let input_tokens = match (self.scenario, n) {
            (Scenario::Underestimate, 0) => 215_098,
            (Scenario::Underestimate, 1) => 216_362,
            (Scenario::Underestimate, 2) => 217_807,
            _ => measured.unwrap().tokens as u64,
        };
        stream
            .send(ModelStreamEvent::Usage {
                usage: ModelUsage {
                    input_tokens: Some(input_tokens),
                    ..Default::default()
                },
            })
            .unwrap();
        if n == 2
            && matches!(
                self.scenario,
                Scenario::NearLimit | Scenario::Underestimate | Scenario::Late
            )
        {
            let source = text
                .split("(observation (ref ")
                .nth(1)
                .unwrap()
                .split(')')
                .next()
                .unwrap();
            let tx = format!("(context-tx (base-version 0) (reason absorbed) (retire {source}))");
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "maintenance".into(),
                    r#type: "function".into(),
                    func_name: "context_tx".into(),
                    arguments: json!({"transaction":tx}).to_string(),
                }],
            });
        }
        Ok(text_response("done"))
    }
}

async fn run_pressure_case(scenario: Scenario) -> (Vec<String>, Vec<serde_json::Value>) {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.orchestrator.session_posture.enabled = false;
    config.usage_pricing.shadow = true;
    let client = Arc::new(PressureClient {
        calls: AtomicU64::new(0),
        scenario,
        requests: Default::default(),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "pressure-test".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Budget".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    for (i, text) in ["old-observation", "advance", "continue"]
        .into_iter()
        .enumerate()
    {
        session
            .send(text, "User-Test", Some(format!("request-{i}")))
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(12), replies.recv())
            .await
            .unwrap()
            .unwrap();
    }
    let views = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().into()),
            topic: Some("runtime/model_usage".into()),
            latest_k: Some(8),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.payload["context_shadow"]["view"].clone())
        .collect();
    let requests = client.requests.lock().unwrap().clone();
    (requests, views)
}

#[tokio::test]
async fn delta_pressure_warns_on_the_old_seed_then_rebuilds_once_after_retirement() {
    let (requests, views) = run_pressure_case(Scenario::NearLimit).await;
    assert_eq!(views.len(), 4, "{views:?}");
    assert_eq!(views[1]["maintenance_assignment"], "headroom");
    assert_eq!(views[2]["new_seed"], false, "{views:?}");
    assert_eq!(views[2]["maintenance_assignment"], "owner", "{views:?}");
    assert!(requests[2].contains("(level warning)"));
    assert!(requests[2].contains("old-observation"));
    assert_eq!(views[3]["delta_reason"], "retired", "{views:?}");
    assert_eq!(views[3]["new_seed"], true);
    assert!(!requests[3].contains("old-observation"));
}

#[tokio::test]
async fn delta_pressure_falls_back_at_the_reserve_and_records_the_rejected_candidate() {
    let (_, views) = run_pressure_case(Scenario::FirstCritical).await;
    assert_eq!(views[1]["new_seed"], true, "{views:?}");
    assert_eq!(views[1]["delta_reason"], "budget");
    assert_eq!(views[1]["initial_budget"], "critical");
    assert_eq!(views[1]["initial_candidate_tokens"], 229_376);

    let (_, views) = run_pressure_case(Scenario::Critical).await;
    assert_eq!(views.len(), 3);
    assert_eq!(views[2]["new_seed"], true, "{views:?}");
    assert_eq!(views[2]["delta_reason"], "budget");
    assert_eq!(views[2]["initial_budget"], "critical");
    assert_eq!(views[2]["initial_candidate_tokens"], 229_376);
}

#[tokio::test]
async fn delta_pressure_never_admits_a_critical_final_body_or_persists_an_unverified_seed() {
    let (_, views) = run_pressure_case(Scenario::LateCritical).await;
    assert_eq!(views.len(), 3);
    assert_eq!(views[2]["delta"], false, "{views:?}");
    assert_eq!(views[2]["new_seed"], false);
    assert_eq!(views[2]["encoded"], views[2]["full"]);
    assert_eq!(views[2]["encoded"], 212_000);
    assert_eq!(views[2]["delta_reason"], "late_budget");
    assert_eq!(views[2]["final_budget"], "critical");
    assert_eq!(views[2]["final_candidate_tokens"], 229_376);
}

#[tokio::test]
async fn delta_pressure_checks_the_bound_execution_before_discarding_a_seed() {
    let (requests, views) = run_pressure_case(Scenario::Compact).await;
    assert_eq!(views[2]["new_seed"], false, "{views:?}");
    assert_eq!(views[2]["encoded"], 213_000);
    assert_eq!(views[2]["maintenance_assignment"], "headroom");
    assert!(!requests[2].contains("(level warning)"));
}

#[tokio::test]
async fn delta_pressure_quiet_growth_remains_deferred() {
    let (requests, views) = run_pressure_case(Scenario::Headroom).await;
    assert_eq!(views[2]["maintenance_assignment"], "headroom");
    assert_eq!(views[2]["new_seed"], false);
    assert!(!requests[2].contains("(level warning)"));
}

#[tokio::test]
async fn delta_pressure_accounts_for_a_recent_same_shape_prediction_miss() {
    let (requests, views) = run_pressure_case(Scenario::Underestimate).await;
    assert_eq!(views[2]["maintenance_assignment"], "owner", "{views:?}");
    assert_eq!(views[2]["new_seed"], false);
    assert!(requests[2].contains("(level warning)"));
    assert_eq!(views[3]["delta_reason"], "retired");
}

#[tokio::test]
async fn delta_pressure_rechecks_the_final_physical_request_before_sending() {
    let (requests, views) = run_pressure_case(Scenario::Late).await;
    assert_eq!(views[2]["final_budget"], "coordinated", "{views:?}");
    assert_eq!(views[2]["maintenance_assignment"], "owner");
    assert_eq!(views[2]["new_seed"], false);
    assert!(requests[2].contains("(level warning)"));
    assert_eq!(views[3]["delta_reason"], "retired");
}
