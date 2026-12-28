//! Reuse across a causal-frontier change is a proof over the already
//! authorized, bounded Context. Never fetch a hidden peer's messages.
use super::*;
use crate::orchestrator::context::{BackgroundTaskView, ConcurrentActivationView};

/// A job on the same root is part of this execution. Its state still needs
/// an explicit live evaluation, but does not make an earlier evaluation a
/// peer's. Never carry a foreign or unattributed job as historical status.
pub(in crate::orchestrator::orchestrator) fn local_work_history(
    session: &str,
    root: &str,
    jobs: &[BackgroundTaskView],
    peers: &[ConcurrentActivationView],
) -> bool {
    !session.is_empty()
        && !root.is_empty()
        && peers.is_empty()
        && jobs
            .iter()
            .all(|job| job.session_id == session && job.root_turn_id.as_deref() == Some(root))
}

/// Scheduler ownership is determined by the active route, not by the
/// existence of unrelated visible work. An owner can continue a bound
/// branch, but a first adoption may not acquire its peer's responsibilities.
pub(in crate::orchestrator::orchestrator) fn schedule_permissions(
    thread: &ThreadRecord,
    context: &ContextView,
    ordinary: bool,
    split: bool,
    objective_control: bool,
    session: &str,
    root: &str,
) -> (bool, bool) {
    let scoped = split
        && thread.executor_kind == "self"
        && thread.kind != ThreadKind::Delivery
        && thread.session_id == session
        && thread.root_turn_id == root
        && !objective_control
        && context.activation.as_ref().is_some_and(|a| {
            a.session_id == session
                && a.thread_id.as_deref() == Some(thread.id.as_str())
                && a.objective_id.is_none()
                && a.objective_evaluation_id.is_none()
        });
    let (first, bound) = seed_turn_permissions(
        ordinary || scoped,
        split,
        session,
        root,
        &context.session_working_set.full_session_ids,
        &context.background_tasks,
        &context.concurrent_activations,
    );
    if !scoped || ordinary {
        return (first, bound);
    }
    let involved = thread.supervision.thread_group_id.is_some()
        || thread.supervision.parent_thread_id.is_some()
        || thread.supervision.supervisor_kind == ThreadSupervisorKind::Objective
        || context
            .thread_groups
            .iter()
            .any(|g| g.supervisor_id == thread.id)
        || context
            .schedules
            .iter()
            .any(|s| s.thread_id == thread.id || s.source_turn_id == root)
        || context
            .work_assignments
            .iter()
            .any(|w| w.session_id == session && w.request_id.as_deref().is_none_or(|r| r == root));
    (first && !involved, bound)
}

/// (first adoption, continuing a previously proven branch). A background
/// command may keep its own branch alive, never grant a new branch access.
/// Eligibility for cross-turn reuse does not authorize retaining peer work.
/// The split layout separately proves read-only dialogue snapshots.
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
    let peer_job = |job: &BackgroundTaskView| {
        read_only_peer(&job.session_id)
            || (split_state
                && job.session_id == session
                && job
                    .root_turn_id
                    .as_deref()
                    .is_some_and(|id| !id.is_empty() && id != root))
    };
    let bound = ordinary
        && jobs.iter().all(|job| {
            peer_job(job)
                || (split_state
                    && job.session_id == session
                    && job.root_turn_id.as_deref() == Some(root))
        });
    // Split transport discards superseded evaluations. Pending tools and
    // unproved scheduler rows require the full, current evaluation.
    let first = ordinary
        && jobs.iter().all(peer_job)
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
    #[derive(PartialEq)]
    enum Field<'a> {
        Exact(&'a SExpr),
        Objectives(BTreeSet<&'a str>),
    }

    fn rows(tree: &SExpr) -> Option<HashMap<&str, Vec<Field<'_>>>> {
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
                match key {
                    "last-activity" | "active-activations" => {}
                    // Updating a sibling's objective may reorder the same IDs.
                    // Compare membership only here. The replacement directory
                    // still carries the current order, never a sorted copy.
                    "active-objectives" => {
                        let SExpr::List(values) = field else {
                            return None;
                        };
                        let mut ids = BTreeSet::new();
                        for value in &values[1..] {
                            let SExpr::Atom(id) = value else {
                                return None;
                            };
                            if id.is_empty() || !ids.insert(id.as_str()) {
                                return None;
                            }
                        }
                        if ids.is_empty() {
                            return None;
                        }
                        stable.push(Field::Objectives(ids));
                    }
                    _ => stable.push(Field::Exact(field)),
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
    /// with today's exact content. Retain the full proof in the logical
    /// TurnEntry, independent of the model-facing representation.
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
            forms.push(append_order(refs.into_values()));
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

// An out-of-order sibling result changes the order once. An ever-growing
// list in the live evaluation defeats append-only continuations. For a
// fully proved suffix, place each late item before its nearest successor
// already on the wire. Later arrivals never move an existing marker.
pub(super) fn project_suffix_order(
    history: &[PromptCacheStructuredDelta],
    parts: &mut [ModelTextPart],
) -> Option<()> {
    let (tail, facts) = parts.split_last_mut()?;
    if !tail.text.contains("(append-order ") {
        return None;
    }
    let mut current = crate::sexpr::parse(tail.text.trim()).ok()?;
    if named_form(&current, "inbox-order").is_some() {
        // Moving rows through the original seed needs its own explicit proof.
        return None;
    }
    let order = named_form(&current, "append-order")?;
    let mut prior = BTreeSet::new();
    let mut moves = Vec::new();
    let mut count = 0;
    for d in history {
        match d.kind {
            PromptCacheDeltaKind::TurnEntry => continue,
            PromptCacheDeltaKind::MindAppend => {}
            PromptCacheDeltaKind::Observation | PromptCacheDeltaKind::ToolOutput => {
                let number = d.source_sequence;
                if let Some(&next) = prior.range(number..).next() {
                    moves.push((count, number, next));
                }
                if number == 0 || !prior.insert(number) {
                    return None;
                }
            }
        }
        count += 1;
    }
    if moves.is_empty()
        || count != facts.len()
        || *order != append_order(prior.into_iter().map(|n| delta_atom(format!("@e{n}"))))
    {
        return None;
    }
    let endpoints = moves
        .iter()
        .flat_map(|&(_, x, y)| [x, y])
        .collect::<HashSet<_>>();
    for d in history.iter().filter(|d| {
        matches!(
            d.kind,
            PromptCacheDeltaKind::Observation | PromptCacheDeltaKind::ToolOutput
        ) && endpoints.contains(&d.source_sequence)
    }) {
        let tree = crate::sexpr::parse(&d.text).ok()?;
        if tree.get_path(&["inbox-append", "observation", "ref"])?
            != &delta_atom(format!("@e{}", d.source_sequence))
        {
            return None;
        }
    }
    let SExpr::List(fields) = &mut current else {
        return None;
    };
    let i = crate::sexpr::find_sub_idx_in_list(fields, "append-order")?;
    fields.remove(i);
    tail.text = format!("\n{current}");
    for (j, (index, late, next)) in moves.into_iter().enumerate() {
        let part = &mut facts[index].text;
        if j == 0 {
            part.push_str("\n(insert-rule \"For each (insert-before X Y), place the appended observation X immediately before Y in logical Inbox order at this step. Keep each once.\")");
        }
        part.push_str(&format!("\n(insert-before @e{late} @e{next})"));
    }
    Some(())
}

fn append_order(refs: impl IntoIterator<Item = SExpr>) -> SExpr {
    let mut order = vec![delta_pair(
        "rule",
        delta_atom(
            "Read the appended observations listed here in this chronological order, once each.",
        ),
    )];
    order.extend(refs);
    delta_list("append-order", order)
}

#[cfg(test)]
mod local_history_tests {
    use super::*;

    #[test]
    fn require_single_root_for_all_visible_jobs_and_no_peer() {
        let mut jobs = vec![BackgroundTaskView {
            task_id: "job".into(),
            session_id: "s".into(),
            root_turn_id: Some("root".into()),
            status: "running".into(),
            command_preview: "make".into(),
            elapsed_secs: 0,
            last_output_age_secs: 0,
            next_wakeup_at: None,
            checkpoint_generation: None,
            checkpoint_due_at: None,
        }];
        let peer = ConcurrentActivationView {
            activation_id: "another".into(),
            session_id: "s".into(),
            root_turn_id: "root".into(),
            thread_kind: "execution".into(),
            thread_id: "child".into(),
            status: "running".into(),
            root_preview: String::new(),
            pending_tools: vec![],
        };
        assert!(local_work_history("s", "root", &[], &[]));
        assert!(local_work_history("s", "root", &jobs, &[]));
        assert!(!local_work_history("s", "root", &jobs, &[peer]));
        jobs.push(jobs[0].clone());
        jobs[1].session_id = "foreign".into();
        assert!(!local_work_history("s", "root", &jobs, &[]));
        jobs[1].session_id = "s".into();
        jobs[1].root_turn_id = Some("another".into());
        assert!(!local_work_history("s", "root", &jobs, &[]));
        jobs[1].root_turn_id = None;
        assert!(!local_work_history("s", "root", &jobs, &[]));
        assert!(!local_work_history("s", "", &[], &[]));
    }
}

#[cfg(test)]
mod order_tests {
    use super::*;
    fn part(text: String) -> ModelTextPart {
        ModelTextPart {
            text,
            cache_boundary_after: true,
            cache_boundary_candidate_after: false,
        }
    }
    #[test]
    fn late_arrivals_keep_original_items_and_reconstruct_chronology() {
        let mut history = Vec::new();
        let mut previous: Vec<ModelTextPart> = Vec::new();
        let mut positions = Vec::new();
        for n in [2, 9, 5, 4, 6, 12, 1, 14] {
            let text=format!("(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e{n}))))");
            history.push(PromptCacheStructuredDelta {
                source_sequence: n,
                observation_id: format!("id{n}"),
                source_observation_id: None,
                kind: PromptCacheDeltaKind::Observation,
                covered_assistant_call_id: None,
                text,
            });
            positions.push(n);
            positions.sort_unstable();
            let order = append_order(positions.iter().map(|i| delta_atom(format!("@e{i}"))));
            let mut parts: Vec<_> = history.iter().map(|d| part(d.text.clone())).collect();
            let tail=format!("(context-delta (operation set-active-evaluation) (kernel (context-pressure (level warning))) {order})");
            parts.push(part(tail.clone()));
            for bad in [
                tail.replace("@e2", "@e23"),
                tail.replace("(kernel", "(inbox-order (before @e9 @e5)) (kernel"),
            ] {
                let mut x = parts.clone();
                x.last_mut().unwrap().text = bad.clone();
                assert!(project_suffix_order(&history, &mut x).is_none());
                assert_eq!(x.last().unwrap().text, bad);
            }
            let compressed = project_suffix_order(&history, &mut parts);
            let tail = parts.pop().unwrap();
            assert!(tail.text.contains("(level warning)"));
            if positions.len() > 2 {
                assert!(compressed.is_some() && !tail.text.contains("append-order"));
            }
            for (a, b) in previous.iter().zip(&parts) {
                assert_eq!(a.text, b.text);
            }
            let mut logical = Vec::new();
            for (d, p) in history.iter().zip(&parts) {
                let seq = d.source_sequence;
                if let Some(i) = logical.iter().position(|&x| x > seq) {
                    assert!(p
                        .text
                        .ends_with(&format!("(insert-before @e{seq} @e{})", logical[i])));
                    logical.insert(i, seq);
                } else {
                    assert!(!p.text.contains("(insert-before "));
                    logical.push(seq);
                }
            }
            assert_eq!(positions, logical);
            previous = parts;
        }
    }
}
