//! An explicit, bounded reducer over already-authorized Events. One instance per
//! evaluation task, never an implicit Session-wide query. Can be replayed on restart.
use super::*;
use crate::event::Event;
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Cold,
    Ongoing,
    NewSeed,
    AfterMaintenance,
    RetryOrRecovery,
    #[default]
    Unclassified,
}

#[derive(Default, Debug, Clone, Serialize, Deserialize)]
pub struct ShadowCounts {
    pub insufficient: u64,
    pub keep: u64,
    pub rebuild: u64,
    pub maintenance: u64,
}
impl ShadowCounts {
    pub fn observe(&mut self, advice: Advice) {
        match advice {
            Advice::Insufficient => self.insufficient += 1,
            Advice::Continue => self.keep += 1,
            Advice::RebuildEncoding => self.rebuild += 1,
            Advice::OfferMaintenance => self.maintenance += 1,
        }
    }
}

// Recovery is a property of a physical request, even when the optional
// shadow observation was absent. Match only this Activation's own suffix.
fn is_response_retry(activation: &str, attempt: &str) -> bool {
    if activation.is_empty() {
        return false;
    }
    let Some(suffix) = attempt
        .strip_prefix(activation)
        .and_then(|s| s.strip_prefix("_response_retry_"))
    else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    digits(suffix)
        || suffix
            .strip_prefix("claim_")
            .and_then(|s| s.split_once('_'))
            .is_some_and(|(revision, index)| digits(revision) && digits(index))
}

#[derive(Default)]
struct Attempt {
    recorded: bool,
    terminal: bool,
    diagnosed: bool,
    phase: Phase,
}

#[derive(Default, Debug, Clone, Serialize, Deserialize)]
pub struct CostReport {
    pub attempts: u64,
    pub interrupted_or_failed: u64,
    pub continued: u64,
    pub shadow: ShadowCounts,
    pub missing_usage: u64,
    pub unknown_cache_split: u64,
    pub invalid_usage: u64,
    pub unpriced: u64,
    pub priced: u64,
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub subtotals: Vec<Subtotal>,
    pub incomplete: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subtotal {
    pub unit: Unit,
    pub version: String,
    pub amount: f64,
    pub by_phase: BTreeMap<Phase, f64>,
    pub attempts: u64,
}

impl CostReport {
    /// A subtotal is never a total across missing data, currencies or quotas.
    pub fn total(&self) -> Option<(Unit, f64)> {
        if self.incomplete || self.attempts == 0 || self.attempts != self.priced {
            return None;
        }
        let unit = &self.subtotals.first()?.unit;
        let mut amount = 0.;
        for s in &self.subtotals {
            if &s.unit != unit {
                return None;
            }
            amount += s.amount;
        }
        amount.is_finite().then(|| (unit.clone(), amount))
    }
    fn start(&mut self) {
        self.attempts += 1;
        self.missing_usage += 1;
    }
    fn record(&mut self, phase: Phase, usage: &ModelUsage, charge: Option<&Charge>) {
        self.missing_usage -= 1;
        let Some(t) = Tokens::checked(usage) else {
            self.invalid_usage += 1;
            return;
        };
        if usage.cached_input_tokens.is_none()
            && usage.uncached_input_tokens.is_none()
            && t.input > t.write
        {
            self.unknown_cache_split += 1;
        }
        for (v, n) in [
            (&mut self.input, t.input),
            (&mut self.cache_read, t.read),
            (&mut self.cache_write, t.write),
            (&mut self.output, t.output),
        ] {
            if v.checked_add(n).is_none() {
                self.incomplete = true;
            }
            *v = v.saturating_add(n);
        }
        let Some(c) = charge else {
            self.unpriced += 1;
            return;
        };
        if !c.verify(usage) {
            self.incomplete = true;
            self.unpriced += 1;
            return;
        }
        if let Some(row) = self
            .subtotals
            .iter_mut()
            .find(|s| s.unit == c.unit && s.version == c.version)
        {
            let sum = row.amount + c.amount;
            if !sum.is_finite() {
                self.incomplete = true;
                return;
            }
            row.attempts += 1;
            row.amount = sum;
            *row.by_phase.entry(phase).or_default() += c.amount;
        } else if self.subtotals.len() < 64 {
            self.subtotals.push(Subtotal {
                unit: c.unit.clone(),
                version: c.version.clone(),
                amount: c.amount,
                attempts: 1,
                by_phase: BTreeMap::from([(phase, c.amount)]),
            });
        } else {
            self.incomplete = true;
            return;
        }
        self.priced += 1;
    }
    pub fn add_sample(&mut self, usage: &ModelUsage, charge: Option<&Charge>) {
        self.start();
        self.record(Phase::Unclassified, usage, charge)
    }
}

/// Feed committed events in causal order from the host's existing authorized
/// subscription or its bounded replay. A root is (context, session, turn),
/// not every subsequent input sent to a delegated Session.
pub struct TaskCosts {
    roots: BTreeSet<(String, String, String)>,
    seen: HashMap<String, Attempt>,
    totals: CostReport,
    started: Option<i64>,
    last: Option<i64>,
}

impl TaskCosts {
    pub fn new(context: &str, session: &str, root: &str) -> Self {
        let mut task = Self {
            roots: BTreeSet::new(),
            seen: HashMap::new(),
            totals: CostReport::default(),
            started: None,
            last: None,
        };
        task.include_root(context, session, root);
        task
    }

    /// The host can explicitly map other roots of an accepted objective.
    pub fn include_root(&mut self, context: &str, session: &str, root: &str) {
        if [context, session, root]
            .iter()
            .any(|v| v.is_empty() || v.len() > 512)
            || self.roots.len() >= 512
        {
            self.mark_gap();
        } else {
            self.roots
                .insert((context.into(), session.into(), root.into()));
        }
    }

    /// Report an observer gap; never infer completeness from a full page.
    pub fn mark_gap(&mut self) {
        self.totals.incomplete = true;
    }

    pub fn report(&self) -> CostReport {
        self.totals.clone()
    }

    pub fn observe(&mut self, e: &Event) {
        let field = |key: &str| {
            e.payload
                .get(key)
                .and_then(|v| v.as_str())
                .unwrap_or_default()
        };
        if !matches!(
            e.topic.as_str(),
            "chat/user_message" | "runtime/model_usage" | "runtime/model_attempt_state"
        ) {
            return;
        }
        let in_scope = |ctx: &str, s: &str, r: &str| {
            [ctx, s, r].iter().all(|v| v.len() <= 512)
                && self.roots.contains(&(ctx.into(), s.into(), r.into()))
        };
        let ctx = field("context_id");
        let session = field("session_id");
        if e.topic == "chat/user_message" {
            if e.actor == "System-Delegation"
                && !field("delegation_id").is_empty()
                && in_scope(
                    field("return_context_id"),
                    field("return_session_id"),
                    field("cost_parent_root"),
                )
            {
                self.include_root(ctx, session, &e.id);
            }
            return;
        }
        if !in_scope(ctx, session, field("root_turn_id")) {
            return;
        }
        let usage = e.topic == "runtime/model_usage";
        let terminal = !usage && e.payload.get("terminal").and_then(|v| v.as_bool()) == Some(true);
        if !usage && !terminal && field("state") != "streaming" {
            return;
        }
        let attempt = field("attempt_id");
        if attempt.is_empty()
            || attempt.len() > 512
            || (self.seen.len() >= 16384 && !self.seen.contains_key(attempt))
        {
            self.mark_gap();
            return;
        }
        if terminal {
            // Admission refusals are not physical calls.
            if let Some(a) = self.seen.get_mut(attempt).filter(|a| !a.terminal) {
                a.terminal = true;
                match field("state") {
                    "continued" => self.totals.continued += 1,
                    "failed"
                    | "cancelled"
                    | "interrupted"
                    | "safety_refusal"
                    | "protocol_invalid"
                    | "context_limit"
                    | "runtime_persistence"
                    | "runtime_internal" => self.totals.interrupted_or_failed += 1,
                    _ => {}
                }
            }
            return;
        }
        let a = self.seen.entry(attempt.into()).or_insert_with(|| {
            self.totals.start();
            Attempt::default()
        });
        if a.recorded {
            return;
        }
        if is_response_retry(field("activation_id"), attempt) {
            a.phase = Phase::RetryOrRecovery;
        }
        if !a.diagnosed {
            if let Some(d) = e.payload.get("context_shadow") {
                if let Some(advice) = d.get("advice").and_then(|v| Advice::deserialize(v).ok()) {
                    self.totals.shadow.observe(advice);
                    a.diagnosed = true;
                }
                if let Some(view) = d.get("view").and_then(|v| View::deserialize(v).ok()) {
                    a.phase = if view.retry || a.phase == Phase::RetryOrRecovery {
                        Phase::RetryOrRecovery
                    } else if view.after_commit {
                        Phase::AfterMaintenance
                    } else if view.new_seed {
                        Phase::NewSeed
                    } else if d.get("ordinal").and_then(|v| v.as_u64()) == Some(1) {
                        Phase::Cold
                    } else {
                        Phase::Ongoing
                    };
                }
            }
        }
        let ts = e.timestamp.timestamp_millis();
        let start = self.started.get_or_insert(ts);
        *start = (*start).min(ts);
        let last = self.last.get_or_insert(ts);
        *last = (*last).max(ts);
        self.totals.elapsed_ms = last.saturating_sub(*start).max(0) as u64;
        if usage {
            a.recorded = true;
            // Parse only bounded numeric facts, never clone provider raw objects.
            let n = |k: &str| e.payload.get("usage")?.get(k)?.as_u64();
            let parsed = ModelUsage {
                input_tokens: n("input_tokens"),
                cached_input_tokens: n("cached_input_tokens"),
                uncached_input_tokens: n("uncached_input_tokens"),
                cache_write_input_tokens: n("cache_write_input_tokens"),
                output_tokens: n("output_tokens"),
                reasoning_tokens: n("reasoning_tokens"),
                ..Default::default()
            };
            let charge = e
                .payload
                .get("charge")
                .and_then(|v| Charge::deserialize(v).ok());
            self.totals.record(a.phase, &parsed, charge.as_ref());
        }
    }
}
