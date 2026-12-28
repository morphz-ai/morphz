//! A shared session's activity is an observation, not another execution
//! binding. Rebuild each record from its own canonical TurnEntry, never from
//! today's set of running peers. Do not retain old grants or delivery IDs.
use super::*;

pub(in crate::orchestrator::orchestrator) struct SessionActivity {
    active: SExpr,
    peers: Vec<SExpr>,
}

// The renderer omits active-activations when the list becomes empty. Treat
// absence as an explicit empty list in the snapshot, not as inheritance.
fn activity(row: &SExpr) -> Option<SExpr> {
    let time = atom(row, &["last-activity"])?;
    chrono::DateTime::parse_from_rfc3339(time).ok()?;
    let mut fields = vec![delta_atom(time)];
    if let Some(live) = named_form(row, "active-activations") {
        for id in children(live)? {
            if !matches!(id, SExpr::Atom(value) if !value.is_empty()) {
                return None;
            }
            fields.push(id.clone());
        }
    }
    Some(delta_list(atom(row, &["id"])?, fields))
}

fn stable(row: &SExpr) -> Option<Vec<&SExpr>> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for field in children(row)? {
        let name = form_name(field)?;
        if !seen.insert(name) {
            return None;
        }
        if !matches!(name, "last-activity" | "active-activations") {
            result.push(field);
        }
    }
    Some(result)
}

impl SessionActivity {
    pub(in super::super) fn between(seed: &SExpr, current: &SExpr) -> Option<Self> {
        let id = atom(seed, &["kernel", "active-session"])?;
        let before = children(named_form(seed, "session-directory")?)?;
        let after = children(named_form(current, "session-directory")?)?;
        if before.len() != after.len() || before.len() < 2 {
            return None;
        }
        let mut active = None;
        let mut peers = Vec::new();
        let mut seen = HashSet::new();
        for (a, b) in before.iter().zip(after) {
            let name = atom(a, &["id"])?;
            if form_name(a)? != "session"
                || form_name(b)? != "session"
                || atom(b, &["id"])? != name
                || !seen.insert(name)
            {
                return None;
            }
            if name == id {
                active = Some(seed_field_patch(
                    a,
                    b,
                    "patch-session",
                    &["id", "last-activity", "active-activations"],
                )?);
            } else {
                if atom(a, &["projection"])? != "full"
                    || named_form(a, "principals").is_none()
                    || stable(a)? != stable(b)?
                {
                    return None;
                }
                activity(a)?;
                activity(b)?;
                peers.push(a.clone());
            }
        }
        Some(Self {
            active: active?,
            peers,
        })
    }

    // A retained peer preview needs independent evidence of continued
    // visibility. The current peer can be ahead of the active Inbox cursor.
    // On later turns, the very same root must be in the revalidated history.
    pub(super) fn project(
        &self,
        history: &[PromptCacheStructuredDelta],
        parts: &mut [ModelTextPart],
    ) -> Option<HashMap<usize, SExpr>> {
        let mut snapshots = HashMap::new();
        let (tail, facts) = parts.split_last_mut()?;
        let mut current = crate::sexpr::parse(tail.text.trim()).ok()?;
        let active = atom(&self.active, &["id"])?;
        let roots = inbox_roots(history);
        let mut previous = self
            .peers
            .iter()
            .map(activity)
            .collect::<Option<Vec<_>>>()?;
        let mut additions = Vec::new();
        let mut count = 0usize;
        let mut explained = false;
        let mut explained_time = false;
        for (i, entry) in history.iter().enumerate() {
            if entry.kind != PromptCacheDeltaKind::TurnEntry {
                count += 1;
                continue;
            }
            let form = crate::sexpr::parse(&entry.text).ok()?;
            let rows = named_form(&form, "session-directory")?;
            let last = i + 1 == history.len();
            let mut index = 0;
            let mut owner_seen = false;
            let mut updates = Vec::new();
            let mut times = Vec::new();
            for row in children(rows)? {
                if form_name(row)? != "session" {
                    return None;
                }
                if atom(row, &["id"])? == active {
                    if owner_seen {
                        return None;
                    }
                    owner_seen = true;
                    continue;
                }
                let base = self.peers.get(index)?;
                if stable(base)? != stable(row)? {
                    return None;
                }
                let next = activity(row)?;
                if previous[index] != next {
                    // Preserve the old idle-only wire representation, even
                    // if a later turn in this branch gains a running peer.
                    if children(&previous[index])?.len() == 1 && children(&next)?.len() == 1 {
                        times.push(next.clone());
                    } else {
                        updates.push(next.clone());
                    }
                    previous[index] = next;
                }
                index += 1;
            }
            if !owner_seen || index != self.peers.len() {
                return None;
            }
            let prev = history.get(i.checked_sub(1)?)?;
            let mut fields = Vec::new();
            if !updates.is_empty() {
                fields.push(delta_list("session-activity", updates));
            }
            if last {
                if let Some(directory) = named_form(&current, "session-directory") {
                    if directory != rows || named_form(&current, "patch-session").is_some() {
                        return None;
                    }
                    *current.get_path_mut(&["session-directory"])? = self.active.clone();
                } else if named_form(&current, "patch-session")? != &self.active {
                    return None;
                }
            }
            if prev.kind == PromptCacheDeltaKind::Observation && has_peer_state(&form) {
                if let Some(peer) = snapshot(&form, active, i, &roots, last) {
                    snapshots.insert(i, peer);
                }
            }
            let needs_peer = !fields.is_empty() || snapshots.contains_key(&i);
            if needs_peer || !times.is_empty() {
                if prev.kind == PromptCacheDeltaKind::TurnEntry {
                    return None;
                }
                let mut text = String::new();
                if !times.is_empty() {
                    if !explained_time {
                        text.push_str("\n(peer-time-rule \"Apply peer-times in order to session-directory last-activity by id, including when evaluation inherits seed. No change to authority.\")");
                        explained_time = true;
                    }
                    text.push_str(&format!("\n{}", delta_list("peer-times", times)));
                }
                if needs_peer && !explained {
                    text.push_str("\n(peer-rule \"Apply session-activity rows (session-id last-activity active-activation-ids...) in order, replacing the whole active list. Peer-state lists read-only sibling threads for this input-step only. Apply its concurrent-activations and in-flight-activations relative to seed. Peers never own @current. Later steps supersede all earlier peer states.\")");
                    explained = true;
                }
                for field in fields {
                    text.push_str(&format!("\n{field}"));
                }
                additions.push((count.checked_sub(1)?, text));
            }
        }
        if count != facts.len() || additions.is_empty() {
            return None;
        }
        // Do not mutate a single part until every row and all old sources
        // have passed. On failure the ordinary explicit evaluation wins.
        tail.text = format!("\n{current}");
        for (i, text) in additions {
            facts[i].text.push_str(&text);
        }
        Some(snapshots)
    }
}

fn inbox_roots(history: &[PromptCacheStructuredDelta]) -> HashMap<&str, (u64, usize)> {
    history
        .iter()
        .enumerate()
        .filter(|(_, item)| item.kind == PromptCacheDeltaKind::Observation)
        .map(|(index, item)| (item.observation_id.as_str(), (item.source_sequence, index)))
        .collect()
}

fn has_peer_state(form: &SExpr) -> bool {
    let Some(kernel) = named_form(form, "kernel") else {
        return false;
    };
    atom(kernel, &["wake", "cause"]) == Some("user-message")
        && (named_form(kernel, "thread-scheduler")
            .and_then(|s| children_of(s, "threads"))
            .is_some_and(|rows| rows.len() > 1)
            || named_form(kernel, "concurrent-activations").is_some()
            || named_form(kernel, "in-flight-activations").is_some())
}

// Only normalize the private verification copy. Failed receipt, pressure or
// binding checks must still send the original live scheduler in full.
pub(super) fn verify_snapshot(
    history: &[PromptCacheStructuredDelta],
    current: &mut SExpr,
) -> Option<Option<SExpr>> {
    let entry = history.last()?;
    let form = crate::sexpr::parse(&entry.text).ok()?;
    if !has_peer_state(&form) {
        return Some(None);
    }
    let active = atom(current, &["patch-session", "id"])?;
    let peer = snapshot(
        &form,
        active,
        history.len() - 1,
        &inbox_roots(history),
        true,
    )?;
    project_kernel(current, named_form(&form, "kernel")?, owner(&form)?)?;
    Some(Some(peer))
}

// A peer can never select the binding, even if the scheduler lists it first.
pub(super) fn owner(form: &SExpr) -> Option<&SExpr> {
    let id = atom(form, &["evaluate", "thread", "id"])?;
    let scheduler = named_form(named_form(form, "kernel")?, "thread-scheduler")?;
    only(scheduler, &["threads", "thread-groups", "queue"])?;
    if !children(named_form(scheduler, "thread-groups")?)?.is_empty()
        || !children(named_form(scheduler, "queue")?)?.is_empty()
    {
        return None;
    }
    let mut found = None;
    for row in children(named_form(scheduler, "threads")?)? {
        if form_name(row)? != "thread" {
            return None;
        }
        if scheduler_thread_id(row)? == id {
            if found.is_some()
                || atom(row, &["phase"])? != "running"
                || atom(row, &["lifecycle"])? != "open"
            {
                return None;
            }
            found = Some(row);
        }
    }
    found
}

fn snapshot(
    form: &SExpr,
    active: &str,
    index: usize,
    roots: &HashMap<&str, (u64, usize)>,
    last: bool,
) -> Option<SExpr> {
    let kernel = named_form(form, "kernel")?;
    let mine = owner(form)?;
    if atom(mine, &["session"])? != active
        || atom(kernel, &["current-activation", "session"])? != active
    {
        return None;
    }
    let directory = children(named_form(form, "session-directory")?)?;
    let mut fields = Vec::new();
    let mut peers = HashMap::new();
    let mut ids = HashSet::new();
    for row in children(named_form(
        named_form(kernel, "thread-scheduler")?,
        "threads",
    )?)? {
        let id = scheduler_thread_id(row)?;
        if !ids.insert(id) {
            return None;
        }
        if row == mine {
            continue;
        }
        only(
            row,
            &[
                "id",
                "session",
                "root-turn",
                "kind",
                "lifecycle",
                "phase",
                "revision",
                "executor",
                "delivery",
                "supervision",
                "supervisor",
            ],
        )?;
        if let Some(supervision) = named_form(row, "supervision") {
            only(
                supervision,
                &[
                    "lifetime",
                    "supervisor-kind",
                    "generation",
                    "completion-contract",
                ],
            )?;
            if atom(supervision, &["supervisor-kind"])? != "runtime"
                || atom(supervision, &["completion-contract"])? != "{}"
            {
                return None;
            }
        }
        let session = atom(row, &["session"])?;
        let root = atom(row, &["root-turn"])?;
        // ThreadPhase and ThreadActivationStatus are different enums. An
        // admitted input can still be idle, then runnable/queued, then
        // running/running. Retain its literal phase, never infer a grant.
        let phase = atom(row, &["phase"])?;
        if active == session
            || root == atom(mine, &["root-turn"])?
            || atom(row, &["kind"])? != "dialogue_turn"
            || atom(row, &["lifecycle"])? != "open"
            || !matches!(phase, "running" | "runnable" | "idle")
            || atom(row, &["delivery"])? != "none"
            || atom(row, &["executor"])? != "self"
            || atom(row, &["supervisor"])? != "dialogue-router"
            || !directory.iter().any(|r| {
                atom(r, &["id"]) == Some(session) && atom(r, &["projection"]) == Some("full")
            })
            || peers.insert(session, (root, phase)).is_some()
        {
            return None;
        }
        fields.push(row.clone());
    }
    if let Some(count) = named_form(kernel, "in-flight-activations") {
        atom(kernel, &["in-flight-activations"])?
            .parse::<usize>()
            .ok()?;
        fields.push(count.clone());
    }
    if let Some(concurrent) = named_form(kernel, "concurrent-activations") {
        let mut activations = Vec::new();
        for activation in children(concurrent)? {
            only(
                activation,
                &[
                    "id",
                    "session",
                    "root-turn",
                    "thread-kind",
                    "thread-id",
                    "status",
                    "root-input",
                ],
            )?;
            let session = atom(activation, &["session"])?;
            let (root, phase) = peers.remove(session)?;
            let reference = atom(activation, &["root-turn"])?;
            let seq = reference.strip_prefix("@e")?.parse::<u64>().ok()?;
            if form_name(activation)? != "activation"
                || atom(activation, &["thread-kind"])? != "dialogue_turn"
                || !matches!(
                    (phase, atom(activation, &["status"])?),
                    ("running", "running") | ("runnable", "queued")
                )
                || !directory.iter().any(|r| {
                    atom(r, &["id"]) == Some(session)
                        && children_of(r, "active-activations").is_some_and(|items| {
                            items
                                .iter()
                                .any(|v| Some(v) == activation.get_path(&["id"]))
                        })
                })
            {
                return None;
            }
            let represented = roots.get(root).filter(|(n, _)| *n == seq);
            if !last && represented.is_none() {
                return None;
            }
            let mut row = activation.clone();
            if represented.is_some_and(|(_, position)| *position < index) {
                *row.get_path_mut(&["root-input"])? =
                    delta_pair("root-input", delta_atom(reference));
            }
            activations.push(row);
        }
        fields.push(delta_list("concurrent-activations", activations));
    }
    Some(delta_list("peer-state", fields))
}

fn children_of<'a>(form: &'a SExpr, key: &str) -> Option<&'a [SExpr]> {
    children(named_form(form, key)?)
}

fn project_kernel(current: &mut SExpr, canonical: &SExpr, mine: &SExpr) -> Option<()> {
    let kernel = named_form(current, "kernel")?;
    // Never remove a duplicate or a field the evaluation requires explicitly.
    only(
        kernel,
        &[
            "cognitive-clock",
            "patch-current-activation",
            "thread-scheduler",
            "wake",
            "patch-turn-control",
            "concurrent-activations",
            "in-flight-activations",
        ],
    )?;
    for name in [
        "thread-scheduler",
        "in-flight-activations",
        "concurrent-activations",
    ] {
        if named_form(kernel, name) != named_form(canonical, name) {
            return None;
        }
    }
    *current.get_path_mut(&["kernel", "thread-scheduler", "threads"])? =
        delta_list("threads", vec![mine.clone()]);
    let SExpr::List(fields) = current.get_path_mut(&["kernel"])? else {
        return None;
    };
    fields.retain(|v| {
        !matches!(
            form_name(v),
            Some("concurrent-activations" | "in-flight-activations")
        )
    });
    Some(())
}

#[cfg(test)]
#[path = "delta_peers_tests.rs"]
mod tests;
