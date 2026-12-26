//! Pre-request estimates, deliberately separate from observed usage.
use super::*;
use std::collections::{BTreeMap, VecDeque};

/// The local transport decision. Never derived from provider cache hits.
/// Keep this closed vocabulary free of application data, IDs and prompt text.
#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeltaReason {
    Disabled,
    UnsupportedShape,
    MissingMeasurement,
    CriticalProjection,
    Recovery,
    PolicyChanged,
    Initial,
    DirectoryUnavailable,
    SeedUnavailable,
    ContractChanged,
    PressureChanged,
    Retired,
    SourceUnavailable,
    CrossTurnBlocked,
    DirectoryChanged,
    ObservationChanged,
    ProjectionChanged,
    MindProjectionChanged,
    LineageUnavailable,
    MindReceiptMissing,
    MindReceiptMismatch,
    MissingCommitSource,
    InvalidHistory,
    MissingMedia,
    MissingOutput,
    BlockLimit,
    Reuse,
    AppendMind,
    Budget,
    LateBudget,
    WorkEscalation,
}

/// Runtime scheduling fact for the measured request, independent of shadow
/// cost recommendations. Never sent to the provider.
#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MaintenanceAssignment {
    Headroom,
    Peer,
    Owner,
    Critical,
    Ineligible,
}

/// Post-binding admission evidence. Local counts, never billable usage.
#[derive(Debug, Copy, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinalBudget {
    MissingCount,
    Incomparable,
    Critical,
    WarningRequired,
    RescueGrowth,
    Coordinated,
}

/// Aggregate estimates for the authorized logical view. They can predate
/// final request packing. Never use these as billable usage or as authority.
#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MaintenanceSpace {
    pub total: usize,
    pub mind: usize,
    pub inbox: usize,
    pub protected: usize,
    pub partial: bool,
}

#[derive(Debug, Copy, Clone, Default, Serialize, Deserialize)]
pub struct View {
    pub full: Option<u64>,
    pub encoded: Option<u64>,
    pub delta: bool,
    pub work: bool,
    pub critical_at: u64,
    pub after_commit: bool,
    /// A newly selected Delta seed, not a user-visible maintenance action.
    #[serde(default)]
    pub new_seed: bool,
    /// Reason for starting a seed or continuing a previous segment. Missing
    /// for historical measurements that did not carry transport diagnostics.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta_reason: Option<DeltaReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintenance_assignment: Option<MaintenanceAssignment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintenance_space: Option<MaintenanceSpace>,
    /// Candidate discarded before binding. The admitted seed's size cannot
    /// explain why the previous Delta was rejected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_budget: Option<FinalBudget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_candidate_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_budget: Option<FinalBudget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_candidate_tokens: Option<u64>,
    pub retry: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Advice {
    Insufficient,
    Continue,
    RebuildEncoding,
    OfferMaintenance,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Estimate {
    pub action: Advice,
    pub target_tokens: u64,
    pub upfront: f64,
    pub saving_per_request: f64,
    pub break_even: Option<u64>,
    pub expected_net: f64,
    pub conservative_net: f64,
    pub upper_quartile_net: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerExposure {
    pub peers: usize,
    pub measured: usize,
    pub cached_input: u64,
    // Sensitivity only: one repeat with these exact inputs and no cache
    // reads, at each peer's observed rate. Never a billed amount.
    pub cold_premium: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Decision {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_exposure: Option<PeerExposure>,
    pub version: u8,
    pub view: View,
    pub ordinal: u32,
    pub samples: usize,
    pub advice: Advice,
    pub reason: String,
    pub reuse: Option<[u32; 3]>,
    pub recent_hit_rate: Option<f64>,
    pub price_version: Option<String>,
    pub candidate_threshold_tokens: Option<u64>,
    pub relief_samples: usize,
    pub recent_growth: Option<i64>,
    pub unit: Option<Unit>,
    pub candidates: Vec<Estimate>,
    /// Prior completed segments only. Not a counterfactual saving.
    pub calibration: Calibration,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Calibration {
    pub forecasts: usize,
    pub remaining_mae: Option<f64>,
    pub within_quartiles: usize,
}

#[derive(Default, Debug)]
pub struct History {
    // Last 64 actually finished work segments for this cohort, not caller hints.
    completed: VecDeque<u32>,
    // Empirical before/after fraction and billed maintenance cost.
    relief: VecDeque<(f64, f64)>,
    errors: VecDeque<(u32, bool)>,
}
#[derive(Debug, Default)]
pub struct Segment {
    committed: bool,
    count: u32,
    recent: VecDeque<(u64, u64)>,
    writes: bool,
    last_full: Option<u64>,
    last_amount: Option<f64>,
    last_read: Option<(u64, Option<f64>)>,
    forecasts: VecDeque<(u32, [u32; 3])>,
}
fn retain<T>(q: &mut VecDeque<T>, v: T, n: usize) {
    if q.len() == n {
        q.pop_front();
    }
    q.push_back(v)
}

impl History {
    pub fn calibration(&self) -> Calibration {
        let n = self.errors.len();
        Calibration {
            forecasts: n,
            remaining_mae: (n > 0)
                .then(|| self.errors.iter().map(|(e, _)| f64::from(*e)).sum::<f64>() / n as f64),
            within_quartiles: self.errors.iter().filter(|(_, inside)| *inside).count(),
        }
    }
    pub fn finish(&mut self, segment: &mut Segment) {
        for (ordinal, q) in &segment.forecasts {
            if let Some(actual) = segment.count.checked_sub(*ordinal) {
                retain(
                    &mut self.errors,
                    (actual.abs_diff(q[1]), (q[0]..=q[2]).contains(&actual)),
                    128,
                );
            }
        }
        if segment.count > 0 {
            retain(&mut self.completed, segment.count, 64);
        }
        *segment = Segment::default();
    }
    pub fn settle(
        &mut self,
        s: &mut Segment,
        d: &Decision,
        usage: &ModelUsage,
        charge: Option<&Charge>,
    ) {
        self.observe(s, d.view, usage, charge);
        if let Some(q) = d
            .reuse
            .filter(|_| d.ordinal == s.count && d.advice != Advice::Insufficient)
        {
            retain(&mut s.forecasts, (d.ordinal, q), 64);
        }
    }
    /// Only consume observations from the chosen path. The first request after
    /// a commit captures realized size relief; zero/negative relief is a sample.
    pub fn observe(
        &mut self,
        s: &mut Segment,
        view: View,
        usage: &ModelUsage,
        charge: Option<&Charge>,
    ) {
        if view.after_commit && !view.retry {
            if let (Some(before), Some(after), Some(cost)) = (s.last_full, view.full, s.last_amount)
            {
                if before > 0 {
                    retain(
                        &mut self.relief,
                        ((after as f64 / before as f64).min(1.), cost),
                        32,
                    );
                }
            }
        }
        if view.after_commit || view.new_seed {
            self.finish(s);
        }
        // Corrections are billed separately and do not buy another clean
        // reuse of the prefix. Do not let them lengthen training segments.
        if view.retry {
            s.recent.clear();
            s.last_full = None;
            s.last_amount = None;
            s.last_read = None;
            return;
        }
        s.count = s.count.saturating_add(1);
        s.last_full = view.full;
        s.last_amount = charge.map(|c| c.amount);
        s.last_read = Tokens::checked(usage)
            .filter(|t| t.input > 0 && usage.cached_input_tokens.is_some() && t.write == 0)
            .map(|t| {
                let premium = charge
                    .and_then(|c| {
                        let r = &c.rates;
                        let cold = line(t.read, r.input_per_million)?;
                        let warm = line(t.read, r.cached_input_per_million)?;
                        Some((cold - warm).max(0.))
                    })
                    .filter(|v| v.is_finite());
                (t.read, premium)
            });
        if let Some(t) = Tokens::checked(usage)
            .filter(|t| t.input > 0 && usage.cached_input_tokens.is_some() && charge.is_some())
        {
            s.writes |= t.write > 0;
            retain(&mut s.recent, (t.input, t.read), 8);
        } else {
            s.recent.clear();
        }
    }
}

impl Segment {
    /// The next request is known to exist. Only previous segments that
    /// reached the same ordinal can inform the remaining reuse distribution.
    pub fn predict(
        &self,
        h: &History,
        view: View,
        pricing: &UsagePricingConfig,
        provider: &str,
        model: &str,
    ) -> Decision {
        self.predict_shared(h, view, pricing, provider, model, None)
    }

    pub(super) fn predict_shared(
        &self,
        h: &History,
        view: View,
        pricing: &UsagePricingConfig,
        provider: &str,
        model: &str,
        peer_exposure: Option<PeerExposure>,
    ) -> Decision {
        let mut d = Decision {
            peer_exposure,
            calibration: h.calibration(),
            version: 1,
            view,
            ordinal: self.count.saturating_add(1),
            samples: 0,
            advice: Advice::Insufficient,
            reason: "unmeasured".into(),
            reuse: None,
            recent_hit_rate: None,
            unit: None,
            candidates: vec![],
            price_version: None,
            candidate_threshold_tokens: None,
            relief_samples: h.relief.len(),
            recent_growth: None,
        };
        let (Some(full), Some(encoded)) = (view.full, view.encoded) else {
            return d;
        };
        if view.retry
            || view.after_commit
            || view.new_seed
            || full.max(encoded) >= view.critical_at
            || full.min(encoded) == 0
        {
            if view.after_commit || view.new_seed {
                d.ordinal = 1;
            }
            d.reason = "safety_or_segment_boundary".into();
            return d;
        }
        let Some((unit, _, p)) = pricing.rates(provider, model, encoded) else {
            d.reason = "missing_price".into();
            return d;
        };
        d.unit = Some(unit);
        d.price_version = Some(p.version.clone());
        if self.writes {
            d.reason = "unknown_rewrite_cost".into();
            return d;
        }
        if let (Some((first, _)), Some((last, _))) = (self.recent.front(), self.recent.back()) {
            d.recent_growth = i64::try_from(i128::from(*last) - i128::from(*first)).ok();
        }
        let mut remaining = h
            .completed
            .iter()
            .filter_map(|v| v.checked_sub(d.ordinal))
            .collect::<Vec<_>>();
        d.samples = remaining.len();
        if remaining.len() < 4 || self.recent.len() < 2 {
            d.reason = "cold_start".into();
            return d;
        }
        remaining.sort_unstable();
        let q = [
            remaining[remaining.len() / 4],
            remaining[remaining.len() / 2],
            remaining[remaining.len() * 3 / 4],
        ];
        d.reuse = Some(q);
        let hit = self.recent.iter().map(|r| r.1 as f64).sum::<f64>()
            / self.recent.iter().map(|r| r.0 as f64).sum::<f64>();
        d.recent_hit_rate = Some(hit);
        let quote = |n: u64, p: f64| {
            let read = ((n as f64 * p) as u64).min(n);
            pricing.quote(
                provider,
                model,
                Tokens {
                    input: n,
                    ordinary: n - read,
                    read,
                    write: 0,
                    output: 0,
                },
            )
        };
        let Some(base) = quote(encoded, hit) else {
            d.reason = "missing_price".into();
            return d;
        };
        // Changing input size may cross a tier. Without an output forecast,
        // do not assume that a different output tariff cancels out.

        let mut consider = |action, target, extra: f64| {
            if target >= encoded || target == 0 {
                return;
            }
            // First request rebuild assumes a fully cold prefix. Subsequent
            // reads use the observed mix. No unobserved cache hits are facts.
            let (Some(new), Some(cold)) = (quote(target, hit), quote(target, 0.)) else {
                return;
            };
            if new.unit != base.unit || cold.unit != base.unit {
                return;
            }
            if pricing
                .rates(provider, model, target)
                .is_none_or(|(_, _, other)| other.output_per_million != p.output_per_million)
            {
                return;
            }
            let upfront = (cold.amount - base.amount).max(0.) + extra;
            let s = base.amount - new.amount;
            let net = |n: u32| (n as f64) * s - upfront;
            if !net(q[2]).is_finite() {
                return;
            }
            d.candidates.push(Estimate {
                action,
                target_tokens: target,
                upfront,
                saving_per_request: s,
                break_even: (s > 0.).then(|| (upfront / s).ceil() as u64),
                expected_net: net(q[1]),
                conservative_net: net(q[0]),
                upper_quartile_net: net(q[2]),
            });
        };
        if view.delta {
            consider(Advice::RebuildEncoding, full, 0.);
        }
        // A local encoding change cannot invalidate other roots. A shared
        // maintenance proposal must also pay for their potential cold reads.
        let peer_cost = d
            .peer_exposure
            .as_ref()
            .map_or(Some(0.), |p| p.cold_premium);
        if let Some(premium) = peer_cost.filter(|_| h.relief.len() >= 3) {
            let mut fractions: Vec<_> = h.relief.iter().map(|p| p.0).collect();
            fractions.sort_by(f64::total_cmp);
            let ratio = fractions[fractions.len() * 3 / 4];
            let cost = h.relief.iter().map(|p| p.1).sum::<f64>() / h.relief.len() as f64;
            consider(
                Advice::OfferMaintenance,
                (full as f64 * ratio).ceil() as u64,
                cost + premium,
            );
        }
        if let Some(best) = d
            .candidates
            .iter()
            .max_by(|a, b| a.conservative_net.total_cmp(&b.conservative_net))
        {
            if best.conservative_net > 0. && best.saving_per_request > 0. {
                d.candidate_threshold_tokens = Some(if best.action == Advice::RebuildEncoding {
                    encoded
                } else {
                    full
                });
                d.advice = best.action;
                d.reason = "positive_lower_quartile".into();
            } else {
                d.advice = Advice::Continue;
                d.reason = "insufficient_payback".into();
            }
        } else if peer_cost.is_none() && h.relief.len() >= 3 {
            d.reason = "unknown_peer_rebuild_cost".into();
        } else {
            d.reason = "no_measured_relief".into();
        }
        d
    }
}

// No raw account, endpoint, body or principal is retained in telemetry.
type Key = [u8; 32];
fn key(s: &[&str]) -> Key {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    for v in s {
        h.update(v.len().to_le_bytes());
        h.update(v);
    }
    h.finalize().into()
}
#[derive(Debug, Default)]
struct Window {
    generation: u64,
    live: BTreeMap<Key, (Key, u64, Segment)>,
    histories: BTreeMap<Key, History>,
}

impl Window {
    fn exposure(
        &self,
        owner: &str,
        cohort: Key,
        peers: &[(&str, &str, Option<u64>)],
    ) -> Option<PeerExposure> {
        let mut seen = std::collections::BTreeSet::new();
        let mut result = PeerExposure {
            peers: 0,
            measured: 0,
            cached_input: 0,
            cold_premium: Some(0.),
        };
        for &(thread, root, epoch) in peers {
            if thread == owner || !seen.insert((thread, root)) {
                continue;
            }
            result.peers += 1;
            let sample = epoch
                .and_then(|epoch| self.live.get(&key(&[thread, root, &epoch.to_string()])))
                .filter(|(other, _, s)| *other == cohort && !s.committed)
                .and_then(|(_, _, s)| s.last_read);
            let Some((read, premium)) = sample else {
                result.cold_premium = None;
                continue;
            };
            result.measured += 1;
            result.cached_input = result.cached_input.saturating_add(read);
            result.cold_premium = result
                .cold_premium
                .zip(premium)
                .map(|(total, extra)| total + extra)
                .filter(|v| v.is_finite());
        }
        (result.peers > 0).then_some(result)
    }
}

#[derive(Debug)]
pub(crate) struct Monitor {
    pub pricing: UsagePricingConfig,
    state: std::sync::Mutex<Window>,
}

#[derive(Clone, Debug)]
pub(crate) struct Ticket {
    monitor: std::sync::Arc<Monitor>,
    thread: Key,
    cohort: Key,
    generation: u64,
    pub decision: Option<Decision>,
}

impl Monitor {
    pub fn new(pricing: UsagePricingConfig) -> Self {
        Self {
            pricing,
            state: Default::default(),
        }
    }
    pub fn begin(
        self: &std::sync::Arc<Self>,
        scope: (&str, &str),
        identity: (&str, &str, u64),
        b: &crate::llm::ModelAttemptBinding,
        effort: &str,
        mut view: View,
        peers: &[(&str, &str, Option<u64>)],
    ) -> Option<Ticket> {
        let (thread, root, epoch) = identity;
        if !self.pricing.shadow || thread.is_empty() {
            return None;
        }
        let thread = key(&[thread, root, &epoch.to_string()]);
        let cohort = key(&[
            scope.0,
            scope.1,
            &b.provider_instance_id,
            &b.route_id,
            &b.route_revision,
            &b.physical_model,
            &b.auth_account_id,
            &b.endpoint,
            effort,
            if view.delta { "delta" } else { "full" },
            if view.work { "work" } else { "chat" },
        ]);
        let mut state = self.state.try_lock().ok()?;
        let exposure = state.exposure(identity.0, cohort, peers);
        state.generation = state.generation.checked_add(1)?;
        let Window {
            generation,
            live,
            histories,
        } = &mut *state;
        // Hard memory budgets. An evicted/cross-route segment is censored, not
        // a short completion. Old tickets cannot update its replacement.
        if !live.contains_key(&thread) && live.len() >= 512 {
            live.pop_first();
        }
        if !histories.contains_key(&cohort) && histories.len() >= 128 {
            histories.pop_first();
        }
        let current = live
            .entry(thread)
            .or_insert_with(|| (cohort, 0, Segment::default()));
        view.after_commit |= current.2.committed;
        current.2.committed = false;
        if current.0 != cohort || current.1 != 0 {
            *current = (cohort, 0, Segment::default());
        }
        current.1 = *generation;
        let history = histories.entry(cohort).or_default();
        let decision = current.2.predict_shared(
            history,
            view,
            &self.pricing,
            &b.provider_instance_id,
            &b.physical_model,
            exposure,
        );
        Some(Ticket {
            monitor: self.clone(),
            thread,
            cohort,
            generation: *generation,
            decision: Some(decision),
        })
    }

    // The next wake can be a group barrier, not the context_tx tool output.
    // Mark the committed transition before a successor can claim this thread.
    pub fn committed(&self, thread: &str, root: &str, epoch: u64) {
        if let Ok(mut state) = self.state.try_lock() {
            if let Some((_, _, s)) = state
                .live
                .get_mut(&key(&[thread, root, &epoch.to_string()]))
            {
                s.committed = true;
            }
        }
    }
    pub fn finish(&self, thread: &str, root: &str, epoch: u64) {
        if let Ok(mut state) = self.state.try_lock() {
            if let Some((cohort, 0, mut segment)) =
                state.live.remove(&key(&[thread, root, &epoch.to_string()]))
            {
                if let Some(h) = state.histories.get_mut(&cohort) {
                    h.finish(&mut segment);
                }
            }
        }
    }
}
impl Ticket {
    pub fn settle(&self, usage: &ModelUsage, charge: Option<&Charge>) {
        if let Ok(mut state) = self.monitor.state.try_lock() {
            let Window {
                live, histories, ..
            } = &mut *state;
            if let (Some((cohort, generation, s)), Some(h)) =
                (live.get_mut(&self.thread), histories.get_mut(&self.cohort))
            {
                if *generation == self.generation && *cohort == self.cohort {
                    *generation = 0;
                    if let Some(d) = &self.decision {
                        h.settle(s, d, usage, charge);
                    }
                }
            }
        }
    }
}
