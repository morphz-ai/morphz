//! Offline verification. No model calls, guessed prices, or threshold writes.
//! ME-08 has linear task aggregates, not request histories. Keep that evidence
//! separate from the measured per-request prefix experiment and simulation.
use morphz::{
    config::{ModelUsagePrice, UsagePricingConfig},
    context_economics::{Advice, CostReport, History, RateCard, Segment, ShadowCounts, Tier, View},
    llm::ModelUsage,
};
use morphz_evals::{
    context_prefix_cache_eval::{
        PrefixCacheEvalConfig, PrefixCacheEvalReport, PrefixCacheStepReport,
    },
    EvalError,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

const ME08: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../docs/research/paper_evaluation/artifacts/me08_prefix_cache_ab_89adf73_all89_20260830"
);
const PAIR: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/fixtures/maintenance_shadow_20261213"
);

fn weights() -> UsagePricingConfig {
    let w = PrefixCacheEvalConfig::default();
    let price = ModelUsagePrice {
        version: "prefix-cache-equivalent-v1".into(),
        input_per_million: Some(1e6),
        cached_input_per_million: Some(1e6 * w.cached_input_discount),
        cache_write_input_per_million: Some(1e6 * w.cache_write_input_multiplier),
        output_per_million: Some(1e6 * w.output_input_multiplier),
    };
    let card = RateCard {
        quota_unit: Some("input-token-equivalent".into()),
        tiers: vec![Tier {
            from_input: 0,
            price,
        }],
    };
    let mut pricing = UsagePricingConfig::default();
    pricing
        .providers
        .entry("eval".into())
        .or_default()
        .insert("benchmark".into(), card);
    pricing
}
#[derive(Deserialize)]
struct Row {
    task: String,
    requests: u32,
    #[serde(flatten)]
    usage: ModelUsage,
}
#[derive(Deserialize)]
struct Arm {
    per_task: Vec<Row>,
    all: Value,
}
#[derive(Deserialize)]
struct Outcome {
    task: String,
    control: u8,
    structured_deltas: u8,
}
#[derive(Deserialize)]
struct Outcomes {
    per_task: Vec<Outcome>,
}

type TaskCostAndHitRate = BTreeMap<String, (f64, f64)>;

fn checked_arm(
    arm: &Arm,
    scores: &BTreeMap<&str, u8>,
    p: &UsagePricingConfig,
) -> Result<(Value, TaskCostAndHitRate), EvalError> {
    let mut totals = CostReport::default();
    let mut requests = 0u64;
    let mut costs = BTreeMap::new();
    let mut zero = vec![];
    let mut passed = 0u64;
    let mut failed_cost = 0.;
    for row in &arm.per_task {
        let score = *scores.get(row.task.as_str()).ok_or("unmatched task")?;
        if score > 1 {
            return Err("unexpected verifier output".into());
        }
        passed += u64::from(score);
        if row.requests == 0 {
            zero.push(row.task.as_str());
            continue;
        }
        // Linear pricing only! Each row is one task, never one physical call.
        let charge = p
            .charge("eval", "benchmark", &row.usage)
            .ok_or("missing bucket or rate")?;
        totals.add_sample(&row.usage, Some(&charge));
        if score == 0 {
            failed_cost += charge.amount;
        }
        requests += u64::from(row.requests);
        let ratio = row.usage.cached_input_tokens.ok_or("missing cache usage")? as f64
            / row.usage.input_tokens.ok_or("missing input")? as f64;
        if !ratio.is_finite()
            || costs
                .insert(row.task.clone(), (charge.amount, ratio))
                .is_some()
        {
            return Err("invalid task usage".into());
        }
    }
    for (key, value) in [
        ("requests", requests),
        ("input_tokens", totals.input),
        ("output_tokens", totals.output),
        ("cached_input_tokens", totals.cache_read),
        ("cache_write_input_tokens", totals.cache_write),
    ] {
        if arm.all[key] != value {
            return Err(format!("audit mismatch: {key}").into());
        }
    }
    let unique = arm
        .per_task
        .iter()
        .map(|r| &r.task)
        .collect::<std::collections::BTreeSet<_>>();
    if unique.len() != scores.len() || unique.len() != arm.per_task.len() {
        return Err("duplicate or missing tasks".into());
    }
    let amount = totals.total().ok_or("incomplete observed cost")?.1;
    Ok((
        json!({"tasks":scores.len(),"passed":passed,"requests":requests,"without_requests":zero,
        "observed_cost":amount,"observed_failure_cost":failed_cost,"observed_per_success":(passed>0).then(||amount/passed as f64),
        "weighted_hit_rate": totals.cache_read as f64/totals.input as f64}),
        costs,
    ))
}

// Mechanical horizon check, not a replay of unrecorded ME-08 requests.
// Task length is only a proxy for a reusable segment. Hold out the last
// half by task name, never train on their outcomes, lengths or identities.
fn horizon(arm: &Arm, p: &UsagePricingConfig) -> Result<Value, EvalError> {
    let mut rows = arm
        .per_task
        .iter()
        .filter(|row| row.requests > 0)
        .collect::<Vec<_>>();
    rows.sort_by_key(|row| &row.task);
    let (train, test) = rows.split_at(rows.len() / 2);
    let mut history = History::default();
    let mut segment = Segment::default();
    for row in train {
        for _ in 0..row.requests {
            history.observe(&mut segment, View::default(), &ModelUsage::default(), None);
        }
        history.finish(&mut segment);
    }
    // Same calibrated fixture for every held-out length. The two values are
    // *not* assertions that any ME-08 task had this Delta or this Full view.
    let view = View {
        full: Some(70_883),
        encoded: Some(92_414),
        delta: true,
        critical_at: 200_000,
        work: true,
        ..Default::default()
    };
    let mut scenarios = vec![];
    for read in [0, 83_172, 91_490] {
        let u = ModelUsage {
            input_tokens: view.encoded,
            cached_input_tokens: Some(read),
            output_tokens: Some(5),
            ..Default::default()
        };
        let c = p
            .charge("eval", "benchmark", &u)
            .ok_or("invalid reference price")?;
        let mut counts = ShadowCounts::default();
        let mut errors = 0u64;
        let mut correct = 0;
        let mut predictions = 0;
        let mut early = 0;
        let mut missed = 0;
        for row in test {
            let mut segment = Segment::default();
            // Observe the two initial requests. Predict only once per task.
            if row.requests < 3 {
                continue;
            }
            for _ in 0..2 {
                history.observe(&mut segment, view, &u, Some(&c));
            }
            let d = segment.predict(&history, view, p, "eval", "benchmark");
            counts.observe(d.advice);
            if let (Some(q), Some(candidate)) = (d.reuse, d.candidates.first()) {
                let remaining = row.requests - d.ordinal;
                errors += u64::from(remaining.abs_diff(q[1]));
                let profitable =
                    f64::from(remaining) * candidate.saving_per_request > candidate.upfront;
                let recommended = d.advice == Advice::RebuildEncoding;
                correct += usize::from(profitable == recommended);
                early += usize::from(!profitable && recommended);
                missed += usize::from(profitable && !recommended);
                predictions += 1;
            }
        }
        scenarios.push(
            json!({"cache_read":read,"prediction_counts":counts,"n":predictions,
            "remaining_mae":(predictions>0).then(||errors as f64/predictions as f64),
            "direction_agrees":correct,"too_early":early,"missed":missed}),
        );
    }
    Ok(
        json!({"train_tasks":train.len(),"holdout_tasks":test.len(),"fixed_view":view,"simulated":scenarios}),
    )
}

fn audit(p: &UsagePricingConfig) -> Result<Value, EvalError> {
    let root = Path::new(ME08);
    let data: Value = serde_json::from_slice(&std::fs::read(root.join("CACHE_AUDIT.json"))?)?;
    let scores: Outcomes =
        serde_json::from_slice(&std::fs::read(root.join("all_89_cache_ab_summary.json"))?)?;
    let control = Arm::deserialize(&data["control"])?;
    let delta = Arm::deserialize(&data["structured-deltas"])?;
    let map = |delta: bool| {
        scores
            .per_task
            .iter()
            .map(|r| {
                (
                    r.task.as_str(),
                    if delta {
                        r.structured_deltas
                    } else {
                        r.control
                    },
                )
            })
            .collect::<BTreeMap<_, _>>()
    };
    if scores.per_task.len() != map(true).len() {
        return Err("duplicate verdicts".into());
    }
    let (a, ac) = checked_arm(&control, &map(false), p)?;
    let (b, bc) = checked_arm(&delta, &map(true), p)?;
    let mut both = 0;
    let mut higher = 0;
    for row in &scores.per_task {
        if row.control == 1 && row.structured_deltas == 1 {
            both += 1;
            let (old, old_hit) = ac.get(&row.task).ok_or("missing baseline")?;
            let (new, new_hit) = bc.get(&row.task).ok_or("missing treatment")?;
            higher += usize::from(new > old && new_hit > old_hit);
        }
    }
    Ok(
        json!({"control":a,"delta":b,"both_passed":both,"higher_hit_and_higher_cost":higher,
        "horizon_stress_test":horizon(&delta,p)?}),
    )
}

fn usage(s: &PrefixCacheStepReport) -> ModelUsage {
    ModelUsage {
        input_tokens: s.input_tokens,
        output_tokens: s.output_tokens,
        uncached_input_tokens: s.uncached_input_tokens,
        cached_input_tokens: s.cached_input_tokens,
        cache_write_input_tokens: s.cache_write_input_tokens,
        ..Default::default()
    }
}

fn replay(
    steps: &[&PrefixCacheStepReport],
    retire: bool,
    p: &UsagePricingConfig,
) -> Result<Value, EvalError> {
    let mut costs = CostReport::default();
    let mut after = CostReport::default();
    let mut shadow = ShadowCounts::default();
    let mut history = History::default();
    let mut segment = Segment::default();
    let mut error = 0u64;
    for (i, s) in steps.iter().enumerate() {
        if s.response_preview.trim() != "OK" {
            return Err("failed synthetic response".into());
        }
        let n = s.full_prompt_estimated_tokens.map(|v| v as u64);
        let view = View {
            full: n,
            encoded: n,
            critical_at: 200_000,
            after_commit: retire && i == 4,
            ..Default::default()
        };
        let d = segment.predict(&history, view, p, "eval", "benchmark");
        shadow.observe(d.advice);
        let u = usage(s);
        let c = p
            .charge("eval", "benchmark", &u)
            .ok_or("incomplete usage")?;
        if (c.amount - s.weighted_token_cost.ok_or("missing reference cost")?).abs() > 1e-6 {
            return Err("reference cost mismatch".into());
        }
        error += n
            .ok_or("no prior estimate")?
            .abs_diff(u.input_tokens.ok_or("missing usage")?);
        history.settle(&mut segment, &d, &u, Some(&c));
        costs.add_sample(&u, Some(&c));
        if i >= 4 {
            after.add_sample(&u, Some(&c));
        }
    }
    Ok(
        json!({"input":costs.input,"cached":costs.cache_read,"including_warmup":costs.total().ok_or("unknown total")?.1,
      "after_boundary":after.total().ok_or("unknown suffix cost")?.1, "input_estimate_mae":error as f64/steps.len() as f64,"cold_shadow":shadow}),
    )
}

fn pair(root: &Path, p: &UsagePricingConfig) -> Result<Value, EvalError> {
    let load = |name: &str| -> Result<PrefixCacheEvalReport, EvalError> {
        Ok(serde_json::from_slice(&std::fs::read(root.join(name))?)?)
    };
    let retire = load("retire.json")?;
    let keep = load("keep.json")?;
    if !keep.keep_history
        || retire.keep_history
        || retire.run_id == keep.run_id
        || retire.model != keep.model
        || retire.history_chars != keep.history_chars
        || retire.observations != keep.observations
        || retire.steps.len() != 16
        || keep.steps.len() != 16
    {
        return Err("mismatched experiment".into());
    }
    let mut result = json!({"model":retire.model,"requests":32});
    for arm in ["legacy", "inbox-first"] {
        let a = keep
            .steps
            .iter()
            .filter(|s| s.arm == arm)
            .collect::<Vec<_>>();
        let b = retire
            .steps
            .iter()
            .filter(|s| s.arm == arm)
            .collect::<Vec<_>>();
        if a.len() != 8
            || b.len() != 8
            || a[4].scenario != "retire-oldest-quarter"
            || a.iter().zip(&b).enumerate().any(|(i, (x, y))| {
                x.scenario != y.scenario
                    || if i < 4 {
                        x.active_context_chars != y.active_context_chars
                    } else {
                        x.active_context_chars <= y.active_context_chars
                    }
            })
        {
            return Err("mismatched prefix or suffix".into());
        }
        result[arm] = json!({"keep":replay(&a,false,p)?,"retire":replay(&b,true,p)?});
    }
    Ok(result)
}

fn main() -> Result<(), EvalError> {
    let p = weights();
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let mut report = json!({"unit":"input-token-equivalent","me08":audit(&p)?});
    match args.as_slice() {
        [] => report["pair"] = pair(Path::new(PAIR), &p)?,
        [arg] if arg == "--me08-only" => {}
        [flag, path] if flag == "--pair" => report["pair"] = pair(Path::new(path), &p)?,
        _ => return Err("usage: context_maintenance_eval [--me08-only | --pair DIRECTORY]".into()),
    }
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frozen_pair_and_me08_totals_match_independent_references() {
        let p = weights();
        let report = audit(&p).unwrap();
        for (arm, cost, requests, passed) in [
            ("control", 53_779_840.6, 1381, 72),
            ("delta", 21_443_523.6, 1307, 71),
        ] {
            assert_eq!(report[arm]["requests"], requests);
            assert_eq!(report[arm]["passed"], passed);
            assert!((report[arm]["observed_cost"].as_f64().unwrap() - cost).abs() < 1e-6);
        }
        assert_eq!(report["both_passed"], 66);
        assert_eq!(report["higher_hit_and_higher_cost"], 6);
        let simulation = &report["horizon_stress_test"]["simulated"];
        assert_eq!(simulation[0]["prediction_counts"]["rebuild"], 44);
        assert_eq!(simulation[1]["missed"], 10);
        assert_eq!(simulation[2]["prediction_counts"]["keep"], 44);
        let pair = pair(Path::new(PAIR), &p).unwrap();
        for layout in ["legacy", "inbox-first"] {
            assert_eq!(
                pair[layout]["keep"]["after_boundary"].as_f64().unwrap()
                    - pair[layout]["retire"]["after_boundary"].as_f64().unwrap(),
                31_520.
            );
            for arm in ["retire", "keep"] {
                assert_eq!(pair[layout][arm]["cold_shadow"]["insufficient"], 8);
            }
        }
    }
}
