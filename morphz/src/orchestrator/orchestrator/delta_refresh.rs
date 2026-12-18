//! Reuse across a causal-frontier change is a proof over the already
//! authorized, bounded Context. Never fetch a hidden peer's messages.
use super::*;
use crate::orchestrator::context::{BackgroundTaskView, ConcurrentActivationView};

/// (first adoption, continuing a previously proven branch). A background
/// command may keep its own branch alive, never grant a new branch access.
/// Only the replaceable evaluation tail can carry read-only peer work.
pub(in crate::orchestrator::orchestrator) fn seed_turn_permissions(
    ordinary: bool,
    split_state: bool,
    session: &str,
    root: &str,
    full_sessions: &[String],
    jobs: &[BackgroundTaskView],
    peers: &[ConcurrentActivationView],
) -> (bool, bool) {
    let read_only_peer = |id: &str| {
        split_state && !id.is_empty() && id != session && full_sessions.iter().any(|s| s == id)
    };
    let bound = ordinary
        && jobs.iter().all(|job| {
            read_only_peer(&job.session_id)
                || (split_state
                    && job.session_id == session
                    && job.root_turn_id.as_deref() == Some(root))
        });
    // Only the split transport discards *all* old evaluations. The current
    // scheduler and pending tools replace the seed's read-only view.
    let first = ordinary
        && jobs.iter().all(|job| read_only_peer(&job.session_id))
        && (peers.is_empty()
            || (split_state
                && peers.iter().all(|p| {
                    (p.session_id == session || read_only_peer(&p.session_id))
                        && !p.root_turn_id.is_empty()
                        && p.root_turn_id != root
                        && matches!(p.thread_kind.as_str(), "execution" | "dialogue_turn")
                })));
    (first, bound)
}

/// A seed and any historical evaluations physically retained on the wire
/// must be readable *now*. A later "clear" cannot retract a previous item.
/// Directory rows are bounded by the session working set. Store only the
/// authority fields, not historical titles, activity or task payloads.
#[derive(Default)]
pub(in crate::orchestrator::orchestrator) struct SessionVisibility(
    HashMap<String, [Option<SExpr>; 3]>,
);

impl SessionVisibility {
    pub(super) fn from_view(view: &SExpr) -> Option<Self> {
        let mut scope = Self::default();
        let Some(SExpr::List(items)) = named_form(view, "session-directory") else {
            return Some(scope);
        };
        for row in &items[1..] {
            let SExpr::Atom(id) = row.get_path(&["id"])? else {
                return None;
            };
            let fields = ["projection", "principals", "parent-session"]
                .map(|key| named_form(row, key).cloned());
            if form_name(row)? != "session"
                || id.is_empty()
                || scope.0.insert(id.clone(), fields).is_some()
            {
                return None;
            }
        }
        Some(scope)
    }

    pub(super) fn covers(&self, previous: &SExpr) -> bool {
        Self::from_view(previous).is_some_and(|old| {
            old.0
                .iter()
                .all(|(id, fields)| self.0.get(id) == Some(fields))
        })
    }
}

/// Permit additions, reordering and volatile activity changes. Match every
/// old row by id, including its projection, principals and all future fields.
/// The caller emits the entire current directory in the replacement tail.
pub(super) fn directory_extends(base: &SExpr, view: &SExpr, active: &str) -> bool {
    fn rows(tree: &SExpr) -> Option<HashMap<&str, Vec<&SExpr>>> {
        let SExpr::List(items) = named_form(tree, "session-directory")? else {
            return None;
        };
        let mut rows = HashMap::new();
        for item in &items[1..] {
            let SExpr::List(fields) = item else {
                return None;
            };
            if form_name(item)? != "session" {
                return None;
            }
            let SExpr::Atom(id) = item.get_path(&["id"])? else {
                return None;
            };
            let mut keys = HashSet::new();
            let mut stable = Vec::new();
            for field in &fields[1..] {
                let key = form_name(field)?;
                if !keys.insert(key) {
                    return None;
                }
                if !matches!(key, "last-activity" | "active-activations") {
                    stable.push(field);
                }
            }
            if id.is_empty()
                || !keys.contains("projection")
                || !keys.contains("principals")
                || rows.insert(id.as_str(), stable).is_some()
            {
                return None;
            }
        }
        Some(rows)
    }
    if named_form(base, "session-directory") == named_form(view, "session-directory") {
        return false;
    }
    let (Some(old), Some(new)) = (rows(base), rows(view)) else {
        return false;
    };
    old.contains_key(active) && old.iter().all(|(id, row)| new.get(id) == Some(row))
}

#[derive(Default)]
pub(in crate::orchestrator::orchestrator) struct LateInbox {
    rows: HashMap<String, u64>,
    placements: Vec<SExpr>,
}

impl LateInbox {
    /// Every previous row must be identical and in sequence. Only a currently
    /// visible chat pair/message or an output *already* in the initial tool
    /// batch can fill a gap. Never infer authority from a short reference.
    pub(super) fn prove(
        before: &[SExpr],
        now: &[SExpr],
        seed: &PromptCacheTransportSeed,
        req: &SessionDeltaCacheRequest<'_>,
    ) -> Option<Self> {
        let mut visible = HashMap::new();
        for obs in req.context_observations {
            if visible.insert(obs.reference.as_str(), obs).is_some() {
                return None;
            }
        }
        let mut result = Self::default();
        let mut old = before.iter().peekable();
        let mut last = 0;
        let mut gap = vec![];
        let mut matched = HashSet::new();
        for row in now {
            let SExpr::Atom(reference) = row.get_path(&["ref"])? else {
                return None;
            };
            let obs = *visible.get(reference.as_str())?;
            if form_name(row)? != "observation"
                || obs.sequence <= last
                || *reference != format!("@e{}", obs.sequence)
            {
                return None;
            }
            last = obs.sequence;
            if old.next_if_eq(&row).is_some() {
                if !seed.context_observation_ids.contains(&obs.id) || !matched.insert(&obs.id) {
                    return None;
                }
                if !gap.is_empty() {
                    let mut position = vec![delta_atom(reference)];
                    position.append(&mut gap);
                    result.placements.push(delta_list("before", position));
                }
                if old.peek().is_none() {
                    break;
                }
                continue;
            }
            if seed.context_observation_ids.contains(&obs.id)
                || !context_observation_supports_delta(obs)
                || req.retired_observation_ids.contains(&obs.id)
                || obs.sequence >= seed.seed_max_observation_sequence?
                || result.rows.insert(obs.id.clone(), obs.sequence).is_some()
            {
                return None;
            }
            match obs.topic.as_str() {
                "chat/user_message" | "chat/reply" => {}
                "chat/tool_output"
                    if seed.initial_deltas.iter().any(|d| {
                        d.kind == PromptCacheDeltaKind::ToolOutput
                            && d.observation_id == obs.id
                            && d.source_sequence == obs.sequence
                    }) => {}
                _ => return None,
            }
            gap.push(delta_atom(reference));
        }
        (old.next().is_none()
            && !result.placements.is_empty()
            && last == seed.seed_max_observation_sequence?
            && matched.len() == seed.context_observation_ids.len())
        .then_some(result)
    }

    pub(in crate::orchestrator::orchestrator) fn contains(&self, obs: &ContextObservation) -> bool {
        self.rows.get(&obs.id) == Some(&obs.sequence)
    }

    /// A saved tool result and a new message must each be represented once,
    /// with today's exact content. Reissue logical order in the live tail
    /// every time, even if all of the appends have already been persisted.
    pub(in crate::orchestrator::orchestrator) fn finish(
        self,
        deltas: &[PromptCacheStructuredDelta],
        visible: &HashMap<&str, &ContextObservation>,
        forms: &mut Vec<SExpr>,
    ) -> bool {
        // Even a strictly unchanged seed can have an interleaved *suffix*:
        // a reply from B becomes visible after A's newer tool result. Keep
        // physical append blocks stable and project logical event order.
        let mut suffix = deltas.iter().filter(|d| {
            matches!(
                d.kind,
                PromptCacheDeltaKind::Observation | PromptCacheDeltaKind::ToolOutput
            ) && !self.rows.contains_key(&d.observation_id)
        });
        if !suffix
            .clone()
            .map(|d| d.source_sequence)
            .is_sorted_by(|a, b| a < b)
        {
            let mut refs = std::collections::BTreeMap::new();
            for delta in &mut suffix {
                let Some(obs) = visible.get(delta.observation_id.as_str()) else {
                    return false;
                };
                if obs.sequence != delta.source_sequence
                    || obs.reference != format!("@e{}", obs.sequence)
                    || refs
                        .insert(obs.sequence, delta_atom(&obs.reference))
                        .is_some()
                {
                    return false;
                }
            }
            let mut order = vec![delta_pair("rule",delta_atom("Read the appended observations listed here in this chronological order, once each."))];
            order.extend(refs.into_values());
            forms.push(delta_list("append-order", order));
        }
        if self.rows.is_empty() {
            return true;
        }
        let mut seen = HashSet::new();
        for delta in deltas {
            let Some(seq) = self.rows.get(&delta.observation_id) else {
                continue;
            };
            let Some(obs) = visible.get(delta.observation_id.as_str()) else {
                return false;
            };
            let kind = if obs.topic == "chat/tool_output" {
                PromptCacheDeltaKind::ToolOutput
            } else {
                PromptCacheDeltaKind::Observation
            };
            if delta.source_sequence != *seq
                || delta.kind != kind
                || !seen.insert(&delta.observation_id)
            {
                return false;
            }
            let Ok(tree) = crate::sexpr::parse(&delta.text) else {
                return false;
            };
            let mut expected = render_context_delta_observation(obs);
            take_annotation_receipt(&mut expected);
            if tree.get_path(&["inbox-append"]) != Some(&expected) {
                return false;
            }
        }
        if seen.len() != self.rows.len() {
            return false;
        }
        let mut fields = vec![delta_pair("rule",delta_atom("After appending, (before X A B ...) moves existing entries A B ... immediately before X in that order. Do not duplicate them."))];
        fields.extend(self.placements);
        forms.push(delta_list("inbox-order", fields));
        true
    }
}
