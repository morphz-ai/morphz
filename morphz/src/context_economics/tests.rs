use super::*;
use crate::event::Event;
use serde_json::json;

fn rates() -> UsagePricingConfig {
    toml::from_str(
        r#"
currency = "USD"
[models.m]
version = "v1"
input_per_million = 2.0
cached_input_per_million = 0.5
cache_write_input_per_million = 2.5
output_per_million = 8.0
[providers.p.m]
quota_unit = "credits"
[[providers.p.m.tiers]]
from_input = 0
[providers.p.m.tiers.price]
version = "v1"
input_per_million = 1.0
cached_input_per_million = 0.25
output_per_million = 3.0
[[providers.p.m.tiers]]
from_input = 1000
[providers.p.m.tiers.price]
version = "v2"
input_per_million = 5.0
cached_input_per_million = 1.25
output_per_million = 6.0
"#,
    )
    .unwrap()
}

fn usage(n: u64) -> ModelUsage {
    ModelUsage {
        input_tokens: Some(n),
        cached_input_tokens: Some(n / 2),
        output_tokens: Some(2),
        reasoning_tokens: Some(1),
        ..Default::default()
    }
}

#[test]
fn prices_are_physical_versioned_and_complete() {
    let mut p = rates();
    assert!(p.shadow);
    assert_eq!(p.charge("p", "m", &usage(999)).unwrap().from_input, 0);
    let c = p.charge("p", "m", &usage(1000)).unwrap();
    assert_eq!(c.from_input, 1000);
    assert_eq!(c.version, "v2");
    assert_eq!(c.unit, Unit::Quota("credits".into()));
    assert!(c.verify(&usage(1000)));
    assert!(!c.verify(&usage(1001)));
    assert!((c.amount - 3137e-6).abs() < 1e-12);
    let mut u = usage(1000);
    u.cache_write_input_tokens = Some(200);
    assert!(p.charge("p", "m", &u).is_none());
    let c = p.charge("other", "m", &u).unwrap();
    assert!((c.amount - 1366e-6).abs() < 1e-12);
    u.uncached_input_tokens = Some(301);
    assert!(p.charge("other", "m", &u).is_none());
    u.uncached_input_tokens = None;
    u.cached_input_tokens = Some(999);
    assert!(p.charge("other", "m", &u).is_none());
    assert!(p.charge("p", "m", &ModelUsage::default()).is_none());
    p.providers
        .get_mut("p")
        .unwrap()
        .get_mut("m")
        .unwrap()
        .tiers
        .reverse();
    assert!(p.charge("p", "m", &usage(999)).is_none());
}

fn event(topic: &str, payload: serde_json::Value) -> Event {
    Event::new(
        "child-root".into(),
        "System-Delegation".into(),
        "test".into(),
        topic.into(),
        payload.as_object().unwrap().clone(),
    )
}
#[test]
fn exact_delegation_roots_retries_gaps_and_duplicate_usage() {
    let p = rates();
    let u = usage(1000);
    let c = p.charge("direct", "m", &u);
    let mut t = TaskCosts::new("c", "s", "r");
    let parent = json!({"context_id":"c","session_id":"s","root_turn_id":"r","attempt_id":"a","state":"streaming","usage":u,"charge":c});
    t.observe(&event("runtime/model_attempt_state", parent.clone()));
    assert_eq!(t.report().missing_usage, 1);
    assert!(t.report().total().is_none());
    let mut retry = parent.clone();
    retry["attempt_id"] = json!("a-retry");
    for ev in [parent.clone(), parent, retry] {
        t.observe(&event("runtime/model_usage", ev));
    }
    t.observe(&event("chat/user_message",json!({"context_id":"d","session_id":"e","return_context_id":"c","return_session_id":"s","cost_parent_root":"r","delegation_id":"delegation"})));
    for r in ["child-root", "progress"] {
        t.observe(&event("runtime/model_usage",json!({"context_id":"d","session_id":"e","root_turn_id":r,"attempt_id":r,"usage":u,"charge":c})));
    }
    let mut report = t.report();
    assert_eq!(
        (report.input, report.priced, report.missing_usage),
        (3000, 3, 0)
    );
    assert!((report.total().unwrap().1 - c.unwrap().amount * 3.).abs() < 1e-12);
    report.add_sample(&u, p.charge("p", "m", &u).as_ref());
    assert!(report.total().is_none());
    t.mark_gap();
    assert!(t.report().total().is_none());
}

#[test]
fn recovered_cost_is_not_another_cold_start_or_a_maintenance_sample() {
    let p = rates();
    let u = usage(1000);
    let c = p.charge("direct", "m", &u).unwrap();
    let mut task = TaskCosts::new("c", "s", "r");
    let view = View {
        new_seed: true,
        after_commit: true,
        full: Some(1000),
        ..Default::default()
    };
    for (id, shadow) in [
        ("a_response_retry_claim_6_0", json!({"view":view})),
        ("a_response_retry_1", serde_json::Value::Null),
        ("a_response_retry_claim_6_bad", serde_json::Value::Null),
        ("other_response_retry_claim_6_0", serde_json::Value::Null),
    ] {
        let row = json!({
            "context_id":"c", "session_id":"s", "root_turn_id":"r",
            "activation_id":"a", "attempt_id":id, "context_shadow":shadow,
            "state":"streaming", "usage":u, "charge":c,
        });
        task.observe(&event("runtime/model_attempt_state", row.clone()));
        task.observe(&event("runtime/model_usage", row));
    }
    let report = task.report();
    assert_eq!(report.attempts, 4);
    let phases = &report.subtotals[0].by_phase;
    assert_eq!(phases[&Phase::RetryOrRecovery], c.amount * 2.);
    assert_eq!(phases[&Phase::Unclassified], c.amount * 2.);

    let (mut history, mut segment) = (History::default(), Segment::default());
    history.observe(&mut segment, view, &u, Some(&c));
    history.observe(
        &mut segment,
        View {
            retry: true,
            ..view
        },
        &u,
        Some(&c),
    );
    assert_eq!(
        segment
            .predict(&history, view, &p, "direct", "m")
            .relief_samples,
        0
    );
}

#[test]
fn predicts_before_usage_short_long_and_safety_boundaries() {
    let pricing = rates();
    let view = View {
        full: Some(1000),
        encoded: Some(4000),
        delta: true,
        critical_at: 12000,
        ..Default::default()
    };
    let u = usage(4000);
    let c = pricing.charge("direct", "m", &u);
    for (n, expect) in [(3, Advice::Continue), (30, Advice::RebuildEncoding)] {
        let mut s = Segment::default();
        let mut h = History::default();
        assert_eq!(
            s.predict(&h, view, &pricing, "direct", "m").advice,
            Advice::Insufficient
        );
        for _ in 0..5 {
            for _ in 0..n {
                h.observe(&mut s, view, &u, c.as_ref());
            }
            h.finish(&mut s);
        }
        for _ in 0..2 {
            h.observe(&mut s, view, &u, c.as_ref());
        }
        let d = s.predict(&h, view, &pricing, "direct", "m");
        assert_eq!(d.advice, expect);
        for invalid in [
            View {
                retry: true,
                ..view
            },
            View {
                after_commit: true,
                ..view
            },
            View {
                critical_at: 4000,
                ..view
            },
        ] {
            assert_eq!(
                s.predict(&h, invalid, &pricing, "direct", "m").advice,
                Advice::Insufficient
            );
        }
    }
}

#[test]
fn insufficient_cache_data_is_not_a_discount_and_a_write_is_not_a_read() {
    let p = rates();
    let mut u = usage(100);
    u.cached_input_tokens = None;
    assert!(p.charge("direct", "m", &u).is_none());
    u.uncached_input_tokens = Some(40);
    u.cache_write_input_tokens = Some(10);
    assert_eq!(Tokens::checked(&u).unwrap().read, 50);
    let mut t = TaskCosts::new("c", "s", "r");
    let ev = json!({"context_id":"c","session_id":"s","root_turn_id":"r","attempt_id":"m","usage":u,"charge":null});
    t.observe(&event("runtime/model_usage", ev));
    assert_eq!(t.report().unpriced, 1);
    assert_eq!(t.report().input, 100);
    assert!(t.report().total().is_none());
    let malformed = json!({"context_id":"c","session_id":"s","root_turn_id":"r","attempt_id":"n","usage":{"input_tokens":100,"output_tokens":12,"reasoning_tokens":25}});
    t.observe(&event("runtime/model_usage", malformed));
    assert_eq!(t.report().invalid_usage, 1);
    assert_eq!(t.report().attempts, 2);
}

#[test]
fn only_committed_relief_and_comparable_samples_support_a_maintenance_offer() {
    let p = rates();
    let mut h = History::default();
    let mut s = Segment::default();
    let v = View {
        full: Some(4000),
        encoded: Some(4000),
        critical_at: 12000,
        ..Default::default()
    };
    let reduced = View {
        after_commit: true,
        full: Some(1800),
        encoded: Some(1800),
        ..v
    };
    let u = usage(4000);
    let c = p.charge("direct", "m", &u);
    let small = usage(1800);
    for _ in 0..6 {
        for _ in 0..16 {
            h.observe(&mut s, v, &u, c.as_ref());
        }
        h.observe(
            &mut s,
            reduced,
            &small,
            p.charge("direct", "m", &small).as_ref(),
        );
        h.finish(&mut s);
    }
    for _ in 0..2 {
        h.observe(&mut s, v, &u, c.as_ref());
    }
    let d = s.predict(&h, v, &p, "direct", "m");
    assert_eq!(d.advice, Advice::OfferMaintenance);
    assert_eq!(d.candidate_threshold_tokens, Some(4000));
    assert_eq!(d.reuse, Some([13, 13, 13]));
    assert_eq!(d.relief_samples, 6);
    assert_eq!(d.candidates[0].target_tokens, 1800);
    let exposure = PeerExposure {
        peers: 2,
        measured: 2,
        cached_input: 100000,
        cold_premium: Some(0.15),
    };
    let shared = s.predict_shared(&h, v, &p, "direct", "m", Some(exposure.clone()));
    assert_eq!(shared.advice, Advice::Continue);
    assert!((shared.candidates[0].upfront - d.candidates[0].upfront - 0.15).abs() < 1e-9);
    let incomplete = s.predict_shared(
        &h,
        v,
        &p,
        "direct",
        "m",
        Some(PeerExposure {
            cold_premium: None,
            ..exposure
        }),
    );
    assert_eq!(incomplete.advice, Advice::Insufficient);
    assert_eq!(incomplete.reason, "unknown_peer_rebuild_cost");
    h.settle(&mut s, &d, &u, c.as_ref());
    assert_eq!(h.calibration().forecasts, 0);
    let mut write = u.clone();
    write.cache_write_input_tokens = Some(1);
    h.observe(&mut s, v, &write, p.charge("direct", "m", &write).as_ref());
    assert_eq!(
        s.predict(&h, v, &p, "direct", "m").reason,
        "unknown_rewrite_cost"
    );
    assert_eq!(
        s.predict(&h, v, &p, "other", "unknown").reason,
        "missing_price"
    );
    h.finish(&mut s);
    assert_eq!(h.calibration().forecasts, 1);
    assert_eq!(h.calibration().remaining_mae, Some(12.0));
}

#[test]
fn a_late_or_duplicate_receipt_cannot_extend_the_replacement_or_another_principal() {
    let p = rates();
    let u = usage(2000);
    let c = p.charge("direct", "m", &u);
    let m = std::sync::Arc::new(Monitor::new(p));
    let b: crate::llm::ModelAttemptBinding = serde_json::from_value(json!({
        "requested_alias":"m","route_id":"r","route_revision":"v","provider_instance_id":"direct",
        "auth_account_id":"not-for-the-report","physical_model":"m","protocol":"mock",
        "provider_adapter":"test","provider_adapter_version":"1","endpoint":"not-for-the-report"
    }))
    .unwrap();
    let v = View {
        full: Some(1000),
        encoded: Some(2000),
        delta: true,
        critical_at: 12000,
        ..Default::default()
    };
    let start = |principal: &str| {
        m.begin(("c", principal), ("t", "r", 1), &b, "low", v, &[])
            .unwrap()
    };
    let stale = start("a");
    let current = start("a");
    stale.settle(&u, c.as_ref());
    for _ in 0..2 {
        current.settle(&u, c.as_ref());
    }
    let next = start("a");
    assert_eq!(next.decision.as_ref().unwrap().ordinal, 2);
    next.settle(&u, c.as_ref());
    let peers = |principal: &str, generation| {
        m.begin(
            ("c", principal),
            ("owner", "second", 1),
            &b,
            "low",
            v,
            &[
                ("t", "r", generation),
                ("t", "r", generation),
                ("owner", "second", Some(1)),
            ],
        )
        .unwrap()
        .decision
        .unwrap()
        .peer_exposure
        .unwrap()
    };
    let known = peers("a", Some(1));
    assert_eq!(
        (known.peers, known.measured, known.cached_input),
        (1, 1, 1000)
    );
    assert!((known.cold_premium.unwrap() - 0.0015).abs() < 1e-12);
    for unknown in [peers("a", None), peers("a", Some(2)), peers("b", Some(1))] {
        assert_eq!(
            (unknown.measured, unknown.cached_input, unknown.cold_premium),
            (0, 0, None)
        );
    }
    m.finish("t", "r", 1);
    assert_eq!(peers("a", Some(1)).measured, 0);
    current.settle(&u, c.as_ref());
    let d = start("a").decision.unwrap();
    assert_eq!((d.ordinal, d.samples), (1, 1));
    assert!(!serde_json::to_string(&d)
        .unwrap()
        .contains("not-for-the-report"));
    assert_eq!(start("b").decision.unwrap().samples, 0);
}
