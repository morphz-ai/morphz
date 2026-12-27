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
    Emergency,
    EmergencyAfterSeed,
    EmergencyTooLarge,
    EmergencyRebind,
}

impl Scenario {
    fn emergency(self) -> bool {
        matches!(
            self,
            Self::Emergency
                | Self::EmergencyAfterSeed
                | Self::EmergencyTooLarge
                | Self::EmergencyRebind
        )
    }
}

/// Exercise the scheduler, assembled messages, committed retirement and
/// next seed. Only the provider's counts and answers are scripted.
struct PressureClient {
    calls: AtomicU64,
    scenario: Scenario,
    requests: std::sync::Mutex<Vec<String>>,
    batches: std::sync::Mutex<Vec<(Vec<Message>, Vec<ToolDefinition>)>>,
}

#[async_trait::async_trait]
impl Client for PressureClient {
    fn model(&self) -> Option<String> {
        Some("pressure-test".into())
    }
    fn prefers_structured_delta_cache_transport(&self, _: Option<&str>) -> bool {
        // Start a new warning seed directly on the first tool wake.
        self.scenario != Scenario::EmergencyAfterSeed || self.calls.load(Ordering::SeqCst) >= 2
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
            (2, Scenario::EmergencyAfterSeed, _) => 226_000,
            (3, s, false) if s.emergency() && text.contains("(kind critical-maintenance)") => {
                220_278
            }
            (3, s, false) if s.emergency() => 230_994,
            (3, Scenario::EmergencyTooLarge, true) => 262_144,
            (3, Scenario::EmergencyRebind, true)
                if text
                    .rsplit_once("(annotation_observation_refs ")
                    .and_then(|(_, refs)| refs.split_once(')'))
                    .is_some_and(|(refs, _)| refs.split_whitespace().count() >= 2) =>
            {
                262_144
            }
            (3, s, true) if s.emergency() => 231_500,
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
        tools: Vec<ToolDefinition>,
        measured: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, RuntimeError> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        let text = model_visible_message_text(&messages[1]);
        self.requests.lock().unwrap().push(text.clone());
        if self.scenario.emergency() {
            self.batches.lock().unwrap().push((messages, tools));
        }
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
        if self.scenario.emergency() && matches!(n, 1 | 2) {
            let two = self.scenario == Scenario::EmergencyAfterSeed && n == 1;
            return Ok(Response {
                content: String::new(),
                tool_calls: (0..=usize::from(two)).map(|i| ToolCallRepr {
                    id: format!("inspect-{n}-{i}"),
                    r#type: "function".into(),
                    func_name: "read".into(),
                    arguments: json!({
                        "path": ".",
                        "select": {"recursive":true,"glob":if i == 0 { "Cargo.toml" } else { "src/lib.rs" },"limit":5},
                        "_morphz": {"intent": format!("inspect-file-{n}-{i}")}
                    })
                    .to_string(),
                }).collect(),
            });
        }
        if (n == 3 && self.scenario.emergency())
            || n == 2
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
    if scenario.emergency() {
        config.permissions.mode = PermissionMode::Custom;
        config.permissions.reviewer = ReviewerKind::Deny;
    }
    config.orchestrator.session_posture.enabled = false;
    config.usage_pricing.shadow = true;
    let client = Arc::new(PressureClient {
        calls: AtomicU64::new(0),
        scenario,
        requests: Default::default(),
        batches: Default::default(),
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
    let old = if scenario == Scenario::EmergencyAfterSeed {
        format!("old-observation {}", "old-evidence ".repeat(3000))
    } else {
        "old-observation".to_owned()
    };
    for (i, text) in [old.as_str(), "advance", "continue"]
        .into_iter()
        .enumerate()
    {
        if scenario.emergency() {
            session
                .send_as_principal_with_options(
                    text,
                    "User-Test",
                    runtime.identity().principal_id.clone(),
                    Some(format!("request-{i}")),
                    SessionMessageOptions {
                        response_annotations: Some(crate::response_annotations::Protocol::On),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
        } else {
            session
                .send(text, "User-Test", Some(format!("request-{i}")))
                .await
                .unwrap();
        }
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
    if matches!(scenario, Scenario::Emergency | Scenario::EmergencyAfterSeed) {
        let batches = std::mem::take(&mut *client.batches.lock().unwrap());
        let wire = crate::provider::ProtocolClient::test_responses_sequence(batches);
        let previous = wire[2]["input"].as_array().unwrap();
        let urgent = wire[3]["input"].as_array().unwrap();
        assert_eq!(wire[2]["tools"], wire[3]["tools"]);
        assert!(wire[2]["prompt_cache_key"].is_string());
        assert_eq!(wire[2]["prompt_cache_key"], wire[3]["prompt_cache_key"]);
        // This receipt is scoped to the previous request. It is deliberately
        // excluded from the reusable prefix, never from the tool evidence.
        let closed = if scenario == Scenario::EmergencyAfterSeed {
            assert!(
                previous.len() >= 6,
                "expected a segmented seed, both initial tools and receipt"
            );
            assert!(previous
                .last()
                .unwrap()
                .to_string()
                .contains("(current-response-annotations "));
            &previous[..previous.len() - 1]
        } else {
            assert!(previous.len() >= 3);
            &previous[..]
        };
        assert!(
            urgent.starts_with(closed),
            "changed a closed input item: {views:?}"
        );
        let suffix = serde_json::to_string(&urgent[closed.len()..]).unwrap();
        assert!(suffix.contains("inspect-file-2"));
        assert!(suffix.contains("(kind critical-maintenance)"));
        assert!(suffix.contains("(level critical)"));
    }
    (requests, views)
}

#[tokio::test]
async fn emergency_appends_the_tool_and_directive_then_rebases_only_after_retirement() {
    let (requests, views) = run_pressure_case(Scenario::Emergency).await;
    assert_eq!(views[3]["maintenance_assignment"], "critical");
    assert_eq!(views[3]["delta"], true, "{views:?}");
    assert_eq!(views[3]["delta_reason"], "reuse");
    assert_eq!(views[3]["new_seed"], false);
    assert_eq!(views[3]["encoded"], 231_500);
    assert!(requests[3].contains("old-observation"));
    assert_eq!(views[4]["new_seed"], true);
    assert_eq!(views[4]["delta_reason"], "retired");
    assert!(!requests[4].contains("old-observation"));
    assert!(!requests[4].contains("(kind critical-maintenance)"));
}

#[tokio::test]
async fn emergency_keeps_a_fresh_warning_seed_and_its_initial_tools() {
    let (requests, views) = run_pressure_case(Scenario::EmergencyAfterSeed).await;
    assert_eq!(views[2]["new_seed"], true, "{views:?}");
    assert!(requests[2].contains("(level warning)"));
    assert_eq!(views[3]["maintenance_assignment"], "critical");
    assert_eq!(views[3]["delta_reason"], "reuse", "{views:?}");
    assert_eq!(views[3]["new_seed"], false);
    assert_eq!(views[4]["new_seed"], true);
    assert!(!requests[4].contains("old-evidence"));
}

#[tokio::test]
async fn emergency_pages_without_adopting_an_oversized_delta() {
    for scenario in [Scenario::EmergencyTooLarge, Scenario::EmergencyRebind] {
        let (requests, views) = run_pressure_case(scenario).await;
        assert_eq!(views[3]["maintenance_assignment"], "critical");
        assert_eq!(views[3]["delta"], false, "{views:?}");
        assert_eq!(views[3]["delta_reason"], "critical_projection");
        assert_eq!(views[3]["new_seed"], false);
        assert_eq!(views[3]["encoded"], 220_278);
        assert!(requests[3].contains("(level critical)"));
        assert!(!requests[4].contains("old-observation"));
    }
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
