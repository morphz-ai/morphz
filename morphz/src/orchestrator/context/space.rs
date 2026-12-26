//! A maintenance decision is about the *whole* authorized working set, even
//! when only a small page of its Inbox fits in the emergency request. Never
//! identify a row outside the current projection or recommend retirement.
use super::*;
use crate::context_economics::MaintenanceSpace;

fn target(pressure: &ContextPressure) -> usize {
    // A planning margin, never an admission threshold or a postcondition.
    // Replenish one warning band's worth of growth when safe to do so.
    let critical = pressure
        .hard_limit
        .saturating_sub(pressure.maintenance_reserve);
    let soft = pressure.soft_limit.min(critical);
    let margin = critical
        .saturating_sub(soft)
        .min(pressure.maintenance_reserve)
        .min(soft / 2);
    soft - margin
}

fn num(name: &str, n: usize) -> SExpr {
    pair(name, atom(n))
}

/// Keep rows in their displayed order. An estimate is not a relevance score.
/// If the whole list won't fit, show individually material rows only, explicitly
/// marking incomplete lists. The aggregate still accounts for every row.
fn detail(name: &str, rows: &[(&str, usize)], budget: usize) -> Option<SExpr> {
    if rows.is_empty() || budget == 0 {
        return None;
    }
    let mut entries = Vec::new();
    let mut units = 0usize;
    let mut floor = 0usize;
    let mut lo = usize::MAX;
    let mut hi = 0;
    for &(id, size) in rows {
        lo = lo.min(size);
        hi = hi.max(size);
        if size < floor {
            continue;
        }
        // Never split ties. Raise the floor past the smallest retained size
        // on overflow, including a row whose own ID cannot fit.
        let item = SExpr::List(vec![atom(id), atom(size)]);
        let cost = text_weight_units(&item.to_string()) as usize + 1;
        entries.push((size, cost, item));
        units = units.saturating_add(cost);
        while units > budget {
            let smallest = entries.iter().map(|(n, _, _)| *n).min()?;
            floor = smallest.saturating_add(1);
            entries.retain(|(n, cost, _)| {
                if *n == smallest {
                    units -= cost;
                    false
                } else {
                    true
                }
            });
        }
    }
    let mut fields = if entries.len() == rows.len() {
        vec![atom("all-visible")]
    } else {
        vec![
            atom("partial"),
            list("visible-range", vec![atom(lo), atom(hi)]),
        ]
    };
    fields.extend(entries.into_iter().map(|(_, _, row)| row));
    Some(list(name, fields))
}

struct Breakdown<'a> {
    frames: Vec<(&'a str, usize)>,
    observed: HashMap<&'a str, usize>,
    totals: MaintenanceSpace,
}

fn breakdown<'a>(
    pressure: &ContextPressure,
    totals: &'a ContextAttribution,
    state: &MindState,
    observations: &[ContextObservation],
) -> Option<Breakdown<'a>> {
    if !matches!(pressure.level.as_str(), "warning" | "critical")
        || totals.estimated_total_tokens == 0
    {
        return None;
    }
    let mut mind = 0usize;
    let mut inbox = 0usize;
    let mut protected = 0usize;
    let mut frames = Vec::new();
    let mut observed = HashMap::new();
    let visible = state
        .frames
        .iter()
        .filter(|f| !state.retired.contains(&f.id))
        .map(|f| f.id.as_str())
        .collect::<HashSet<_>>();
    for c in &totals.components {
        let n = c.estimated_tokens;
        match c.kind.as_str() {
            "frame" if visible.contains(c.id.as_str()) => {
                frames.push((c.id.as_str(), n));
                mind = mind.saturating_add(n);
                if state.protected.contains(&c.id) {
                    protected = protected.saturating_add(n);
                }
            }
            "mind_structure" => mind = mind.saturating_add(n),
            "observation" => {
                observed.insert(c.id.as_str(), n);
                inbox = inbox.saturating_add(n);
            }
            _ => {}
        }
    }
    if frames.len() != visible.len() {
        // No stale or partially attributed Mind summary.
        return None;
    }
    Some(Breakdown {
        totals: MaintenanceSpace {
            total: totals.estimated_total_tokens,
            mind,
            inbox,
            protected,
            partial: observations.len() != observed.len(),
        },
        frames,
        observed,
    })
}

pub(super) fn recorded_space(
    pressure: &ContextPressure,
    totals: &ContextAttribution,
    state: &MindState,
    observations: &[ContextObservation],
) -> Option<MaintenanceSpace> {
    let result = breakdown(pressure, totals, state, observations)?;
    if result.totals.mind.checked_add(result.totals.inbox)? > result.totals.total
        || observations
            .iter()
            .any(|o| !result.observed.contains_key(o.id.as_str()))
    {
        return None;
    }
    Some(result.totals)
}

impl ContextView {
    /// Same source as the alert, with no IDs, prompt changes or store reads.
    pub(crate) fn maintenance_space(&self) -> Option<MaintenanceSpace> {
        recorded_space(
            &self.pressure,
            &self.attribution,
            &self.state,
            &self.observations,
        )
    }
}

pub(super) fn estimate(
    pressure: &ContextPressure,
    totals: &ContextAttribution,
    state: &MindState,
    observations: &[ContextObservation],
    activation: Option<&ActivationFocus>,
) -> Option<SExpr> {
    let Breakdown {
        frames,
        observed,
        totals,
    } = breakdown(pressure, totals, state, observations)?;
    let MaintenanceSpace {
        mind,
        inbox,
        protected,
        ..
    } = totals;
    let mut current = HashSet::new();
    if let Some(a) = activation {
        current.insert(a.root_event_id.as_str());
        current.insert(a.trigger_event_id.as_str());
        current.extend(a.signal_batch.iter().map(|s| s.event_id.as_str()));
    }
    let mut rows = Vec::new();
    let mut historical = 0usize;
    for o in observations {
        let n = *observed.get(o.id.as_str())?;
        if !o.protected && !current.contains(o.id.as_str()) {
            historical = historical.saturating_add(n);
        }
        rows.push((o.reference.as_str(), n));
    }
    let goal = target(pressure);
    let mut fields = vec![
        num("mind", mind),
        num("inbox", inbox),
        num(
            "other",
            pressure
                .estimated_tokens
                .saturating_sub(mind.saturating_add(inbox)),
        ),
        num("protected-frames", protected),
        num("visible-older-unprotected-inbox", historical),
        num("aim-if-safe", goal),
        num(
            "relief-to-aim",
            pressure.estimated_tokens.saturating_sub(goal),
        ),
    ];
    if rows.len() < observed.len() {
        fields.push(pair("inbox-page", atom("partial")));
    }
    // Bound the mutable diagnostic tail to a fraction of the reserve. On
    // small windows keep aggregate facts only.
    let allowance = (pressure.maintenance_reserve / 64).min(512);
    fields.extend(detail("frames", &frames, allowance));
    fields.extend(detail("observations", &rows, allowance));
    Some(list("space-estimate", fields))
}

#[test]
fn detail_is_bounded_stable_and_explicit_about_ties() {
    let rows = [("f1", 6), ("f2", 900), ("f3", 6), ("f4", 800)];
    assert_eq!(
        detail("frames", &rows, 20).unwrap().to_string(),
        "(frames partial (visible-range 6 900) (f2 900) (f4 800))"
    );
    assert!(detail("frames", &rows, 500)
        .unwrap()
        .to_string()
        .contains("all-visible"));
    assert_eq!(
        detail("frames", &[("a", 27); 700], 512)
            .unwrap()
            .to_string(),
        "(frames partial (visible-range 27 27))"
    );
    assert!(detail("frames", &rows, 0).is_none());
}
