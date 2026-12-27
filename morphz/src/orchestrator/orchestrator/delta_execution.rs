//! Projection of ordinary user turns and tool steps for the Responses Delta transport.
//! The canonical TurnEntry, return binding and receipts remain in Runtime.
//! Only discard a replaceable tail when its decision inputs are accounted for.
//! Inspect typed envelopes and the reserved _morphz keys only. Never interpret body text.
use super::*;

fn atom<'a>(form: &'a SExpr, path: &[&str]) -> Option<&'a str> {
    match form.get_path(path)? {
        SExpr::Atom(value) if !value.is_empty() => Some(value),
        _ => None,
    }
}

fn children(form: &SExpr) -> Option<&[SExpr]> {
    match form {
        SExpr::List(items) => items.get(1..),
        _ => None,
    }
}

fn only(form: &SExpr, keys: &[&str]) -> Option<()> {
    let mut seen = HashSet::new();
    for field in children(form)? {
        let key = form_name(field)?;
        if !keys.contains(&key) || !seen.insert(key) {
            return None;
        }
    }
    Some(())
}

// A step records which event woke which thread, never a live grant, delivery
// ID or annotation receipt. The exact same record can therefore remain when
// a new root takes over. Only the final step can stand in for an evaluation,
// after verify_current has checked the live contract and current references.
const STEP_RULE: &str = "A final input-step or tool-step replaces prior evaluations and has no active background tasks. @current is its bound thread and root-input, never the most recent thread. Steps give event, local time and clock tick. Inherit seed format. Runtime binds delivery. Only for a final tool-step with annotations on, the trailing steps of that execution are eligible and Runtime verified their calls' supplied _morphz fields as accepted (execution.progress, execution.title, intent in that order when present). An input-step starts a new root with no eligible tool refs. Earlier steps are history without receipts or authority. A later explicit evaluation overrides steps.";

#[derive(PartialEq)]
struct Step {
    binding: SExpr,
    event: SExpr,
    // Part of the proof, never part of the model-visible step. The patch
    // may reference a queue only if the canonical entry actually had one.
    scheduled: bool,
    // Cross-check the live attempt before dropping the tail. The attempt
    // changes every step and is not part of the reusable binding.
    attempt: Option<usize>,
}

// A patch inherits the configured limit only after seed_field_patch has
// verified it. Both representations must agree on the live work budget.
fn work_budget(control: &SExpr, patch: bool) -> Option<(usize, usize)> {
    const FIELDS: &[&str] = &[
        "attempt",
        "phase",
        "context-tx-available",
        "context-transactions-used",
        "context-transactions-limit",
    ];
    only(control, if patch { &FIELDS[..4] } else { FIELDS })?;
    let attempt = atom(control, &["attempt"])?.parse::<usize>().ok()?;
    let used = atom(control, &["context-transactions-used"])?
        .parse::<usize>()
        .ok()?;
    if attempt == 0
        || atom(control, &["phase"])? != "work"
        || atom(control, &["context-tx-available"])? != "true"
        || (!patch
            && used
                >= atom(control, &["context-transactions-limit"])?
                    .parse::<usize>()
                    .ok()?)
    {
        return None;
    }
    Some((attempt, used))
}

// A new root must reset a previous execution's transaction count.
fn turn_start(control: &SExpr, patch: bool) -> Option<SExpr> {
    (work_budget(control, patch)? == (1, 0)).then(|| delta_pair("turn-start", delta_atom(1)))
}

// Compare complete authorized rows before encoding any seed references.
// A queue change, cancellation, a newly active peer, or a dropped waiting
// thread must keep its own explicit evaluation, even on a later empty queue.
pub(super) fn stable_schedule(seed: &SExpr, now: &SExpr) -> bool {
    fn queue(view: &SExpr) -> Option<&SExpr> {
        named_form(
            named_form(named_form(view, "kernel")?, "thread-scheduler")?,
            "queue",
        )
    }
    fn waiting<'a>(view: &'a SExpr, scheduled: &HashSet<&str>) -> Option<Vec<&'a SExpr>> {
        let scheduler = named_form(named_form(view, "kernel")?, "thread-scheduler")?;
        only(scheduler, &["threads", "thread-groups", "queue"])?;
        if !children(named_form(scheduler, "thread-groups")?)?.is_empty() {
            return None;
        }
        let active = atom(view, &["evaluate", "thread", "id"])?;
        let mut found = false;
        let mut peers = Vec::new();
        for row in children(named_form(scheduler, "threads")?)? {
            let id = scheduler_thread_id(row)?;
            if id == active
                && !found
                && !scheduled.contains(id)
                && atom(row, &["phase"])? == "running"
            {
                found = true;
            } else if id != active
                && atom(row, &["delivery"])? == "none"
                && matches!(
                    (
                        scheduled.contains(id),
                        atom(row, &["lifecycle"])?,
                        atom(row, &["phase"])?
                    ),
                    (true, "open", "waiting") | (false, "completed", "idle")
                )
            {
                // A completed row may be the sole copy of an outcome. It
                // stays in the seed; compare its full text and all metadata.
                peers.push(row);
            } else {
                return None;
            }
        }
        found.then_some(peers)
    }
    if queue(seed) != queue(now) {
        return false;
    }
    let Some(items) = queue(now).and_then(children) else {
        return true;
    };
    if items.is_empty() {
        return true;
    }
    let mut ids = HashSet::new();
    for item in items {
        if form_name(item) != Some("scheduled") || atom(item, &["status"]) != Some("queued") {
            return false;
        }
        let Some(id) = atom(item, &["thread"]) else {
            return false;
        };
        ids.insert(id);
    }
    waiting(seed, &ids).is_some_and(|before| waiting(now, &ids) == Some(before))
}

fn one_thread(kernel: &SExpr, patch: bool) -> Option<(&SExpr, bool)> {
    let scheduler = named_form(kernel, "thread-scheduler")?;
    only(scheduler, &["threads", "thread-groups", "queue"])?;
    let queue = children(named_form(scheduler, "queue")?)?;
    let scheduled = match queue {
        [] => false,
        // LiveFields only emits this marker after exact Seed equality.
        [SExpr::Atom(tag)] if patch && tag == "same-as-seed" => true,
        rows if !patch && rows.iter().all(|r| form_name(r) == Some("scheduled")) => true,
        _ => return None,
    };
    // compact_thread_scheduler only emits seed-threads for byte-identical
    // rows. The caller checks membership against the original snapshot too.
    let mut live = children(named_form(scheduler, "threads")?)?
        .iter()
        .filter(|r| !scheduled || form_name(r) != Some("seed-threads"));
    let row = live.next()?;
    if live.next().is_some() {
        return None;
    }
    if !children(named_form(scheduler, "thread-groups")?)?.is_empty()
        || atom(row, &["phase"])? != "running"
        || atom(row, &["lifecycle"])? != "open"
    {
        return None;
    }
    Some((row, scheduled))
}

// A seed made mid-execution (e.g. following retirement) already contains
// the physical execution row. Keep the identical, single authorized binding
// in the canonical proof; an omitted scheduler cannot prove a tool wake.
pub(super) fn unchanged_execution(base: &SExpr, view: &SExpr) -> Option<SExpr> {
    let kernel = named_form(view, "kernel")?;
    let scheduler = named_form(kernel, "thread-scheduler")?;
    if named_form(named_form(base, "kernel")?, "thread-scheduler")? != scheduler
        || named_form(kernel, "context-pressure").is_some()
        || named_form(kernel, "concurrent-activations").is_some()
        || named_form(kernel, "background-tasks").is_some()
        || atom(kernel, &["wake", "cause"])? != "tool-output"
    {
        return None;
    }
    work_budget(named_form(kernel, "turn-control")?, false)?;
    let (row, false) = one_thread(kernel, false)? else {
        return None;
    };
    (atom(row, &["kind"])? == "execution"
        && atom(row, &["delivery"])? == "none"
        && atom(row, &["id"])? == atom(view, &["evaluate", "thread", "id"])?
        && named_form(row, "execution-target").is_some())
    .then(|| scheduler.clone())
}

fn settled_member(obs: &SExpr) -> Option<()> {
    match atom(obs, &["tool"])? {
        "read" | "search" => Some(()),
        "edit" | "write" => (atom(obs, &["actor"])? == "System-Executor"
            && atom(obs, &["topic"])? == "chat/tool_output"
            && atom(obs, &["kind"])? == crate::event::TYPE_TOOL_OUTPUT)
            .then_some(()),
        "exec" => {
            // Transport success alone also covers running jobs and nonzero
            // exits. Check only the executor's typed envelope, never stdout.
            if atom(obs, &["actor"])? != "System-Executor"
                || atom(obs, &["topic"])? != "chat/tool_output"
                || atom(obs, &["kind"])? != crate::event::TYPE_TOOL_OUTPUT
                || atom(obs, &["content", "representation"])? != "full"
            {
                return None;
            }
            #[derive(serde::Deserialize)]
            struct Receipt<'a> {
                kind: &'a str,
                execution: &'a str,
                process_status: &'a str,
                exit_code: i64,
            }
            let receipt: Receipt<'_> =
                serde_json::from_str(atom(obs, &["content", "text"])?).ok()?;
            (receipt.kind == "exec_result"
                && receipt.execution == "completed"
                && receipt.process_status == "succeeded"
                && receipt.exit_code == 0)
                .then_some(())
        }
        _ => None,
    }
}

// A committed edit can publish several diffs between two results. Keep every
// diff in the prompt, in its original position. It is never a tool receipt or
// a wake source. No other intervening observation can be stepped over.
fn batch_suffix(
    history: &[PromptCacheStructuredDelta],
    count: usize,
) -> Option<(&[PromptCacheStructuredDelta], &[PromptCacheStructuredDelta])> {
    if count == 0 || count > history.len() {
        return None;
    }
    let mut start = history.len();
    let mut left = count;
    let mut next = u64::MAX;
    let mut session = None;
    while left > 0 {
        start = start.checked_sub(1)?;
        let item = &history[start];
        if item.source_sequence >= next {
            return None;
        }
        next = item.source_sequence;
        match item.kind {
            PromptCacheDeltaKind::ToolOutput => left -= 1,
            PromptCacheDeltaKind::Observation if left < count => {
                let form = crate::sexpr::parse(&item.text).ok()?;
                let obs = form.get_path(&["inbox-append", "observation"])?;
                let owner = atom(obs, &["session"])?;
                if item.covered_assistant_call_id.is_some()
                    || atom(obs, &["ref"])? != format!("@e{}", item.source_sequence)
                    || atom(obs, &["kind"])? != crate::event::TYPE_FILE_CHANGE
                    || atom(obs, &["topic"])? != "chat/file_change"
                    || atom(obs, &["actor"])? != "System-CodingTools"
                    || session.get_or_insert_with(|| owner.to_owned()) != owner
                {
                    return None;
                }
            }
            _ => return None,
        }
    }
    if let Some(owner) = session {
        let last = crate::sexpr::parse(&history.last()?.text).ok()?;
        if atom(&last, &["inbox-append", "observation", "session"])? != owner {
            return None;
        }
    }
    Some(history.split_at(start))
}

// The scheduler wakes a batch once, with a control event that has no Inbox
// reference. Bind it to the complete, visible set of successful results before
// projecting the step. Record the proof on the canonical wake so replay and
// subsequent appends do not need the old scheduler event again.
pub(in crate::orchestrator::orchestrator) fn bind_settled_batch(
    history: &mut [PromptCacheStructuredDelta],
    event: &Event,
) -> Option<()> {
    if event.topic != "runtime/action_group_settled"
        || event.actor != "Runtime-ActionScheduler"
        || event.event_type != "runtime_control"
    {
        return None;
    }
    let field = |key: &str| event.payload.get(key)?.as_str();
    let attempt = field("attempt_id")?;
    let count = usize::try_from(event.payload.get("member_count")?.as_u64()?).ok()?;
    let (entry, prior) = history.split_last_mut()?;
    if count < 2
        || entry.kind != PromptCacheDeltaKind::TurnEntry
        || field("wake_policy")? != "direct_signal"
        || field("action_group_id")? != format!("action_group_{attempt}")
        || event.id != format!("action_group_settled_{}", field("action_group_id")?)
    {
        return None;
    }
    let (before, members) = batch_suffix(prior, count)?;
    let call = members.first()?.covered_assistant_call_id.as_deref()?;
    if before
        .iter()
        .rev()
        .find(|m| m.kind != PromptCacheDeltaKind::Observation)
        .is_some_and(|d| d.covered_assistant_call_id.as_deref() == Some(call))
    {
        return None;
    }
    let mut form = crate::sexpr::parse(&entry.text).ok()?;
    let active = named_form(named_form(&form, "kernel")?, "current-activation")?;
    if atom(active, &["trigger", "event"])? != event.id
        || atom(active, &["session"])? != field("session_id")?
        || atom(active, &["principal", "id"])? != field("principal_id")?
        || atom(active, &["root-turn", "id"])? != field("root_turn_id")?
        || atom(&form, &["evaluate", "thread", "id"])? != field("thread_id")?
    {
        return None;
    }
    let mut refs = Vec::with_capacity(count);
    let mut calls = HashSet::new();
    let mut has_writer = false;
    for member in members
        .iter()
        .filter(|m| m.kind == PromptCacheDeltaKind::ToolOutput)
    {
        if member.covered_assistant_call_id.as_deref() != Some(call) || member.source_sequence == 0
        {
            return None;
        }
        let output = crate::sexpr::parse(&member.text).ok()?;
        let source = named_form(&output, "source")?;
        let obs = output.get_path(&["inbox-append", "observation"])?;
        let id = atom(source, &["tool-call", "id"])?;
        let name = atom(source, &["tool-call", "name"])?;
        let reference = format!("@e{}", member.source_sequence);
        if atom(source, &["attempt"])? != attempt
            || atom(obs, &["tool"])? != name
            || atom(obs, &["tool-status"])? != "success"
            || atom(obs, &["session"])? != field("session_id")?
            || atom(obs, &["principal"])? != field("principal_id")?
            || atom(obs, &["caused-by"])? != id
            || atom(obs, &["ref"])? != reference
            || !calls.insert(id.to_owned())
        {
            return None;
        }
        settled_member(obs)?;
        has_writer |= crate::orchestrator::edit_barrier::is_edit(name);
        refs.push(delta_atom(reference));
    }
    if members.len() > count && !has_writer {
        return None;
    }
    let SExpr::List(wake) = form.get_path_mut(&["kernel", "wake"])? else {
        return None;
    };
    wake.push(delta_list("settled-outputs", refs));
    entry.text = form.to_string();
    Some(())
}

// Derive from the immutable, already visibility-checked event and the
// adjacent canonical TurnEntry. No lookup of old thread state or guessing
// from the last message. An unproved batch, deferred wake or foreign root cannot bind.
fn step(fact: &PromptCacheStructuredDelta, entry: &PromptCacheStructuredDelta) -> Option<Step> {
    if entry.kind != PromptCacheDeltaKind::TurnEntry {
        return None;
    }
    let form = crate::sexpr::parse(&entry.text).ok()?;
    describe(fact, entry, &form, None)
}

// Compare the canonical TurnEntry and the final seed-relative patch through
// the same projection. A patch-thread may inherit only the verified generation.
fn describe(
    fact: &PromptCacheStructuredDelta,
    entry: &PromptCacheStructuredDelta,
    form: &SExpr,
    original: Option<&Step>,
) -> Option<Step> {
    let tool = match fact.kind {
        PromptCacheDeltaKind::ToolOutput => true,
        PromptCacheDeltaKind::Observation => false,
        _ => return None,
    };
    if atom(form, &["operation"])? != "set-active-evaluation" {
        return None;
    }
    let kernel = named_form(form, "kernel")?;
    let (row, scheduled) = if !tool && named_form(kernel, "thread-scheduler").is_none() {
        // The Chat projection has no work scheduler. Its verified
        // evaluate/thread and root-turn are still present.
        (None, false)
    } else {
        let (row, scheduled) = one_thread(kernel, original.is_some())?;
        (Some(row), scheduled)
    };
    let scope = named_form(
        form,
        if original.is_some() {
            "patch-evaluate"
        } else {
            "evaluate"
        },
    )?;
    let thread = named_form(scope, "thread")?;
    let id = atom(thread, &["id"])?;
    let root = atom(thread, &[if tool { "origin-turn" } else { "turn" }])?;
    let input = atom(scope, &["root-input", "observation-ref"])?;
    let reference = format!("@e{}", fact.source_sequence);
    let active = named_form(
        kernel,
        if original.is_some() {
            "patch-current-activation"
        } else {
            "current-activation"
        },
    )?;
    let [signal] = children(named_form(active, "signal-batch")?)? else {
        return None;
    };
    let batch = named_form(named_form(kernel, "wake")?, "settled-outputs");
    let (kind, event, visible, observed) = if let Some(group) = batch {
        let refs = children(group)?;
        if !tool || refs.len() < 2 || refs.last()? != &delta_atom(&reference) {
            return None;
        }
        (
            "runtime/action_group_settled",
            atom(signal, &["event"])?,
            "false",
            "none",
        )
    } else {
        let kind = if tool {
            "chat/tool_output"
        } else {
            "chat/user_message"
        };
        (kind, reference.as_str(), "true", reference.as_str())
    };
    if entry.observation_id != format!("turn-entry:{root}:{}", atom(active, &["id"])?)
        || atom(active, &["id"])? != atom(scope, &["activation", "id"])?
        || atom(active, &["trigger", "event"])? != event
        || atom(active, &["trigger", "kind"])? != kind
        || atom(signal, &["observation-ref"])? != observed
        || atom(signal, &["kind"])? != kind
        || atom(kernel, &["wake", "event"])? != event
        || atom(kernel, &["wake", "visible-in-inbox"])? != visible
        || atom(kernel, &["wake", "cause"])? != if tool { "tool-output" } else { "user-message" }
        || atom(thread, &["kind"])? != if tool { "execution" } else { "dialogue-turn" }
        || (!tool && (input != event || fact.observation_id != root))
    {
        return None;
    }
    let mut binding = vec![
        delta_pair("thread", delta_atom(id)),
        delta_pair("root-input", delta_atom(input)),
        delta_pair(
            "principal",
            delta_atom(atom(scope, &["activation", "principal"])?),
        ),
    ];
    if let Some(row) = row {
        // Recall can execute on its owning DialogueTurn without acquiring
        // a physical target. Do not relax the target check for any other tool.
        let local_recall = tool
            && atom(row, &["kind"])? == "dialogue_turn"
            && atom(kernel, &["wake", "tool"])? == "recall"
            && named_form(row, "execution-target").is_none();
        if atom(row, &["id"])? != id
            || atom(row, &["kind"])?
                != if tool && !local_recall {
                    "execution"
                } else {
                    "dialogue_turn"
                }
        {
            return None;
        }
        binding.push(named_form(row, "revision")?.clone());
        match form_name(row)? {
            "patch-thread" if tool => {
                binding.push(named_form(&original?.binding, "generation")?.clone());
            }
            "thread"
                if atom(row, &["root-turn"])? == root
                    && atom(row, &["executor"])? == "self"
                    && atom(row, &["delivery"])? == "none"
                    && atom(row, &["supervisor"])? == "dialogue-router" =>
            {
                binding.push(delta_pair(
                    "generation",
                    delta_atom(atom(row, &["supervision", "generation"])?),
                ));
            }
            _ => return None,
        }
        if let Some(target) = named_form(row, "execution-target") {
            binding.push(target.clone());
        } else if tool && !local_recall {
            return None;
        }
    }
    let patch = original.is_some();
    let control = named_form(
        kernel,
        if patch {
            "patch-turn-control"
        } else {
            "turn-control"
        },
    );
    let attempt = if tool {
        // A nonzero count is not an ongoing maintenance request. The first
        // step after cooldown must explicitly restore availability.
        let (attempt, used) = work_budget(control?, patch)?;
        if used > 0 {
            binding.push(delta_pair("context-transactions-used", delta_atom(used)));
            binding.push(delta_pair("context-tx-available", delta_atom("true")));
        }
        Some(attempt)
    } else {
        if let Some(control) = control {
            binding.push(turn_start(control, patch)?);
        }
        None
    };
    // A scheduler-only wake need not advance the clock. The canonical
    // kernel and its compact patch both omit fields equal to the seed.
    // Never infer a tick from the previous step or a malformed clock.
    let tick = match named_form(kernel, "cognitive-clock") {
        Some(clock) => atom(clock, &["tick"])?,
        None if batch.is_some() => "same-as-seed",
        None => return None,
    };
    let fields = vec![
        batch.cloned().unwrap_or_else(|| delta_atom(event)),
        delta_atom(atom(
            form,
            &["evaluation-environment", "local-time", "current"],
        )?),
        delta_pair("tick", delta_atom(tick)),
    ];
    Some(Step {
        attempt,
        scheduled,
        binding: delta_list(
            if tool {
                "execution-binding"
            } else {
                "input-binding"
            },
            binding,
        ),
        event: delta_list(if tool { "tool-step" } else { "input-step" }, fields),
    })
}

// Reuse only fields whose identity and value were proved in this request.
// Turn entries are still persisted in full. No historical directory, grant,
// activation id, or title is ever copied to an ordinary input/tool step.
pub(in crate::orchestrator::orchestrator) struct IdleActivity {
    active: SExpr,
    peers: Vec<SExpr>,
}

impl IdleActivity {
    pub(super) fn between(seed: &SExpr, current: &SExpr) -> Option<Self> {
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
            if form_name(a)? != "session" || atom(b, &["id"])? != name || !seen.insert(name) {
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
                // Only the timestamp of an already visible, idle peer can move.
                // Includes every unknown field, authority, order and membership.
                if named_form(a, "active-activations").is_some()
                    || atom(a, &["projection"])? != "full"
                    || named_form(a, "principals").is_none()
                {
                    return None;
                }
                peer_time(a, b)?;
                peers.push(a.clone());
            }
        }
        Some(Self {
            active: active?,
            peers,
        })
    }

    // Project only the time of a known row, once per transition. Each event is
    // anchored on the fact immediately before its original TurnEntry. If the
    // wire cannot represent it, keep the complete seed-relative directory.
    fn project(
        &self,
        history: &[PromptCacheStructuredDelta],
        parts: &mut [ModelTextPart],
    ) -> Option<()> {
        let (tail, facts) = parts.split_last_mut()?;
        let mut current = crate::sexpr::parse(tail.text.trim()).ok()?;
        let directory = named_form(&current, "session-directory")?;
        let active = atom(&self.active, &["id"])?;
        let mut times: Vec<_> = self
            .peers
            .iter()
            .map(|p| atom(p, &["last-activity"]).map(str::to_owned))
            .collect::<Option<_>>()?;
        let mut additions = Vec::new();
        let mut count = 0usize;
        for (i, entry) in history.iter().enumerate() {
            if entry.kind != PromptCacheDeltaKind::TurnEntry {
                count += 1;
                continue;
            }
            let form = crate::sexpr::parse(&entry.text).ok()?;
            let rows = named_form(&form, "session-directory")?;
            if i + 1 == history.len() && rows != directory {
                return None;
            }
            let mut index = 0;
            let mut owner = false;
            let mut updates = Vec::new();
            for row in children(rows)? {
                if atom(row, &["id"])? == active {
                    if owner {
                        return None;
                    }
                    owner = true;
                    continue;
                }
                let base = self.peers.get(index)?;
                let time = peer_time(base, row)?;
                if times[index] != time {
                    times[index] = time.to_owned();
                    updates.push(delta_pair(atom(base, &["id"])?, delta_atom(time)));
                }
                index += 1;
            }
            if !owner || index != self.peers.len() {
                return None;
            }
            if !updates.is_empty() {
                let prev = history.get(i.checked_sub(1)?)?;
                if prev.kind == PromptCacheDeltaKind::TurnEntry {
                    return None;
                }
                let mut text = String::new();
                if additions.is_empty() {
                    text.push_str("\n(peer-time-rule \"Apply peer-times in order to session-directory last-activity by id, including when evaluation inherits seed. No change to authority.\")");
                }
                text.push_str(&format!("\n{}", delta_list("peer-times", updates)));
                additions.push((count.checked_sub(1)?, text));
            }
        }
        if count != facts.len() || additions.is_empty() {
            return None;
        }
        let SExpr::List(fields) = &mut current else {
            return None;
        };
        let pos = crate::sexpr::find_sub_idx_in_list(fields, "session-directory")?;
        fields[pos] = self.active.clone();
        tail.text = format!("\n{current}");
        // Insert before step projection, so the bound step stays last.
        for (i, text) in additions {
            facts[i].text.push_str(&text);
        }
        Some(())
    }
}

fn peer_time<'a>(base: &SExpr, row: &'a SExpr) -> Option<&'a str> {
    seed_field_patch(base, row, "time", &["last-activity"])?;
    let t = atom(row, &["last-activity"])?;
    chrono::DateTime::parse_from_rfc3339(t).ok()?;
    Some(t)
}

// VerifiedMind already re-proves the entire chain against the current view.
// Only a matching typed append can replace the explicit kernel.version.
fn inherit_version(history: &[PromptCacheStructuredDelta], tail: &mut ModelTextPart) -> Option<()> {
    let last = history
        .iter()
        .rev()
        .find(|d| d.kind == PromptCacheDeltaKind::MindAppend)?;
    let mut form = crate::sexpr::parse(tail.text.trim()).ok()?;
    let version = atom(&form, &["kernel", "version"])?;
    if last.observation_id != format!("mind:{version}")
        || atom(&form, &["operation"])? != "set-active-evaluation"
    {
        return None;
    }
    let block = crate::sexpr::parse(&last.text).ok()?;
    if atom(&block, &["operation"])? != "append-mind" || atom(&block, &["to-version"])? != version {
        return None;
    }
    let SExpr::List(kernel) = form.get_path_mut(&["kernel"])? else {
        return None;
    };
    let i = crate::sexpr::find_sub_idx_in_list(kernel, "version")?;
    kernel.remove(i);
    tail.text = format!("\n{form}");
    Some(())
}

pub(super) fn project_steps(
    parts: &mut [ModelTextPart],
    history: &[PromptCacheStructuredDelta],
    peers: Option<&IdleActivity>,
) {
    if history
        .last()
        .is_some_and(|v| v.kind == PromptCacheDeltaKind::TurnEntry)
    {
        if let Some(tail) = parts.last_mut() {
            inherit_version(history, tail);
        }
        if let Some(rows) = peers {
            rows.project(history, parts);
        }
        delta_refresh::project_suffix_order(history, parts);
    }
    let mut facts = parts.iter_mut();
    let mut prior = None;
    let mut explained = false;
    let mut explained_start = false;
    for pair in history.windows(2) {
        let [fact, entry] = pair else { unreachable!() };
        if fact.kind == PromptCacheDeltaKind::TurnEntry {
            continue;
        }
        let Some(part) = facts.next() else { return };
        let Some(s) = step(fact, entry) else {
            prior = None;
            continue;
        };
        if !explained {
            part.text.push_str(&format!(
                "\n{}",
                delta_pair("step-rule", delta_atom(STEP_RULE))
            ));
            explained = true;
        }
        if !explained_start && named_form(&s.binding, "turn-start").is_some() {
            part.text.push_str("\n(turn-start-rule \"On the final input-step, (turn-start 1) sets turn-control to work attempt 1, 0 context transactions used, context-tx available. Keep seed limits.\")");
            explained_start = true;
        }
        if prior.as_ref() != Some(&s.binding) {
            part.text.push_str(&format!("\n{}", s.binding));
        }
        part.text.push_str(&format!("\n{}", s.event));
        prior = Some(s.binding);
    }
}

// Reconstruct the exact ordered acknowledged field list, including omissions.
// A supplied argument never proves its own acceptance. The caller must also
// compare this to the round-tripped Runtime receipt for this source.
fn submitted_fields(source: &SExpr) -> Option<SExpr> {
    let args =
        crate::session_io::native::parse_tool_arguments(atom(source, &["tool-call", "arguments"])?)
            .ok()?;
    let meta = args.get("_morphz")?.object().ok()?;
    let mut fields = vec![delta_atom(atom(source, &["ref"])?)];
    for (key, val) in meta {
        match key.as_str() {
            "execution" => {
                for (name, body) in val.object().ok()? {
                    if !matches!(name.as_str(), "progress" | "title") {
                        return None;
                    }
                    body.string()?;
                    fields.push(delta_atom(format!("execution.{name}")));
                }
            }
            "intent" => {
                val.string()?;
                fields.push(delta_atom("intent"));
            }
            _ => return None,
        }
    }
    (fields.len() > 1).then(|| delta_list("accepted-by-source", fields))
}

pub(in crate::orchestrator::orchestrator) fn append_execution_message(
    message: &Message,
    history: &[PromptCacheStructuredDelta],
    posture: SessionPosture,
) -> Option<Message> {
    if message.name.as_deref()? != crate::llm::MODEL_DELTA_TAIL_NAME {
        return None;
    }
    let mut segmented = segmented_model_text(message)?;
    let parts = &mut segmented.parts;
    let tail = parts
        .last()?
        .text
        .starts_with("\n(current-response-annotations ");
    let end = parts.len().checked_sub(1 + usize::from(tail))?;
    let current = crate::sexpr::parse(parts.get(end)?.text.trim()).ok()?;
    let [.., fact, entry] = history else {
        return None;
    };
    let stamp = step(fact, entry)?;
    if describe(fact, entry, &current, Some(&stamp))? != stamp {
        return None;
    }
    if !parts
        .get(end.checked_sub(1)?)?
        .text
        .ends_with(&format!("\n{}", stamp.event))
    {
        return None;
    }
    let receipt = if tail {
        Some(crate::sexpr::parse(parts.last()?.text.trim()).ok()?)
    } else {
        None
    };
    verify_current(&current, history, receipt.as_ref(), &stamp.binding, posture)?;
    parts.truncate(end);
    let mut result = segmented_text_message("user", segmented).ok()?;
    result.name = Some(crate::llm::MODEL_APPEND_DELTA_NAME.into());
    Some(result)
}

fn verify_current(
    current: &SExpr,
    history: &[PromptCacheStructuredDelta],
    receipt: Option<&SExpr>,
    binding: &SExpr,
    posture: SessionPosture,
) -> Option<()> {
    only(
        current,
        &[
            "patch-encoding",
            "thread-encoding",
            "operation",
            "patch-session",
            "kernel",
            "evaluation-environment",
            "patch-evaluate",
        ],
    )?;
    // Material changes to observation state must keep the explicit evaluation.
    let kernel = named_form(current, "kernel")?;
    only(
        kernel,
        &[
            "cognitive-clock",
            "patch-current-activation",
            "thread-scheduler",
            "wake",
            "patch-turn-control",
        ],
    )?;
    let active = named_form(kernel, "patch-current-activation")?;
    let scope = named_form(current, "patch-evaluate")?;
    let thread = named_form(scope, "thread")?;
    let tool = form_name(binding)? == "execution-binding";
    let root = atom(thread, &[if tool { "origin-turn" } else { "turn" }])?;
    let id = atom(binding, &["thread"])?;
    let reference = atom(binding, &["root-input"])?;
    let last = history.iter().rev().nth(1)?;
    let event = format!("@e{}", last.source_sequence);
    let has_scheduler = named_form(kernel, "thread-scheduler").is_some();
    if has_scheduler != (posture == SessionPosture::Work) || (tool && !has_scheduler) {
        return None;
    }
    let env = named_form(current, "evaluation-environment")?;
    only(env, &["model-selection", "local-time", "session-io-return"])?;
    let reply = named_form(env, "session-io-return")?;
    if atom(env, &["model-selection"])? != "same-as-seed"
        || atom(reply, &["carrier"])? != "native_v3"
        || atom(reply, &["caller_format", "id"])? != "morphz.chat"
        || atom(reply, &["body_value_schema"])? != "same-as-seed"
    {
        return None;
    }
    let annotations = match atom(reply, &["annotations_enabled"])? {
        "true" => true,
        "false" => false,
        _ => return None,
    };
    let mut refs = children(named_form(reply, "annotation_observation_refs")?)?
        .iter()
        .map(|v| match v {
            SExpr::Atom(n) => Some(n.as_str()),
            _ => None,
        })
        .collect::<Option<HashSet<_>>>()?;
    if !tool {
        let observed = crate::sexpr::parse(&last.text).ok()?;
        let obs = observed.get_path(&["inbox-append", "observation"])?;
        let session = atom(current, &["patch-session", "id"])?;
        if has_scheduler && atom(one_thread(kernel, true)?.0, &["session"])? != session {
            return None;
        }
        return (last.observation_id == root
            && reference == event
            && refs.is_empty()
            && receipt.is_none()
            && named_form(kernel, "patch-turn-control").is_some() == named_form(binding, "turn-start").is_some()
            && atom(obs, &["ref"])? == event
            && matches!(atom(obs, &["kind"])?, crate::event::TYPE_USER_MESSAGE | crate::event::TYPE_SESSION_MESSAGE)
            && atom(obs, &["topic"])? == "chat/user_message"
            && atom(obs, &["principal"])? == atom(binding, &["principal"])?
            && atom(obs, &["session"])? == session
            // The preview can be empty for typed Session IO, even when
            // the authorized root and trigger identify this exact event.
            && atom(active, &["root-turn", "event"])? == event
            && atom(active, &["root-turn", "kind"])? == "chat/user_message"
            && atom(active, &["root-turn", "id"])? == root
            && atom(thread, &["turn"])? == root)
            .then_some(());
    }
    let wake = named_form(kernel, "wake")?;
    if named_form(wake, "settled-outputs").is_some() {
        // A scheduler wake has no individual tool name. The complete set of
        // results is checked below, including any prior annotation receipts.
        only(
            wake,
            &["cause", "visible-in-inbox", "event", "settled-outputs"],
        )?;
    } else if atom(wake, &["tool"])? == "context_tx" {
        return None;
    }
    if annotations != receipt.is_some() {
        return None;
    }
    let mut receipts: HashMap<&str, &SExpr> = HashMap::new();
    if let Some(r) = receipt {
        let [execution, generation, rows @ ..] = children(r)? else {
            return None;
        };
        if form_name(r)? != "current-response-annotations"
            || form_name(execution)? != "execution"
            || atom(r, &["execution"])? != id
            || form_name(generation)? != "generation"
            || atom(r, &["generation"])? != atom(binding, &["generation"])?
        {
            return None;
        }
        for item in rows {
            let [SExpr::Atom(source), _kind, ..] = children(item)? else {
                return None;
            };
            if form_name(item)? != "accepted-by-source" || receipts.insert(source, item).is_some() {
                return None;
            }
        }
    }
    let mut remaining = history;
    while let [.., result, entry] = remaining {
        if result.kind != PromptCacheDeltaKind::ToolOutput
            || entry.kind != PromptCacheDeltaKind::TurnEntry
            || !entry
                .observation_id
                .starts_with(&format!("turn-entry:{root}:"))
        {
            break;
        }
        let stamp = step(result, entry)?;
        if &stamp.binding != binding {
            return None;
        }
        // A TurnEntry may follow several outputs. Consume them together so
        // the previous step and all receipt checks remain aligned.
        let group = named_form(&stamp.event, "settled-outputs").and_then(children);
        let (_, outputs) = remaining.split_last()?;
        let width = group.map_or(1, |refs| refs.len());
        let (prior, facts) = batch_suffix(outputs, width)?;
        remaining = prior;
        for (i, result) in facts
            .iter()
            .filter(|m| m.kind == PromptCacheDeltaKind::ToolOutput)
            .enumerate()
        {
            let output = crate::sexpr::parse(&result.text).ok()?;
            let obs = output.get_path(&["inbox-append", "observation"])?;
            let reference = format!("@e{}", result.source_sequence);
            if result.kind != PromptCacheDeltaKind::ToolOutput
                || group.is_some_and(|refs| refs[i] != delta_atom(&reference))
                || atom(obs, &["tool-status"])? != "success"
                || atom(obs, &["ref"])? != reference
                || atom(obs, &["tool"])? == "context_tx"
            {
                return None;
            }
            if group.is_some() {
                settled_member(obs)?;
            }
            if annotations {
                let src = named_form(&output, "source")?;
                if !refs.remove(reference.as_str())
                    || receipts.remove(atom(src, &["ref"])?)? != &submitted_fields(src)?
                {
                    return None;
                }
            }
        }
        // Only the final step replaces evaluate. Earlier steps carry no
        // authority unless the current response accepts their annotations.
        // A previous failure still has its own immutable observation.
        if !annotations {
            break;
        }
    }
    (refs.is_empty() && receipts.is_empty()).then_some(())
}

#[cfg(test)]
mod inheritance_tests {
    use super::*;

    #[test]
    fn settled_reads_require_a_complete_ordered_batch_on_the_bound_route() {
        let event = Event::new(
            "action_group_settled_action_group_a".into(),
            "Runtime-ActionScheduler".into(),
            "runtime_control".into(),
            "runtime/action_group_settled".into(),
            serde_json::json!({
                "session_id":"s","principal_id":"p","thread_id":"t","root_turn_id":"root",
                "attempt_id":"a","action_group_id":"action_group_a","member_count":2,
                "wake_policy":"direct_signal"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        let output = |n| PromptCacheStructuredDelta {
            kind: PromptCacheDeltaKind::ToolOutput,
            observation_id: format!("o{n}"),
            source_sequence: n,
            source_observation_id: None,
            covered_assistant_call_id: Some("call_a".into()),
            text: format!(
                "(context-delta (source (attempt a) (tool-call (id c{n}) (name read)))
                (inbox-append (observation (session s) (principal p) (ref @e{n})
                (caused-by c{n}) (tool read) (tool-status success))))"
            ),
        };
        let mut entry = prompt_cache_turn_entry_delta("root", "next", 8, vec![]);
        entry.text = format!(
            "(context-delta (kernel (current-activation
            (trigger (event {})) (session s) (principal (id p)) (root-turn (id root)))
            (wake (cause tool-output))) (evaluate (thread (id t))))",
            event.id
        );
        let original = [output(6), output(8), entry];
        let mut valid = original.clone();
        bind_settled_batch(&mut valid, &event).unwrap();
        assert!(valid[2].text.contains("(settled-outputs @e6 @e8)"));
        for (key, value) in [
            ("member_count", serde_json::json!(3)),
            ("wake_policy", serde_json::json!("none")),
            ("thread_id", serde_json::json!("other")),
            ("principal_id", serde_json::json!("other")),
            ("session_id", serde_json::json!("other")),
            ("root_turn_id", serde_json::json!("other")),
        ] {
            let mut changed = event.clone();
            changed.payload.insert(key.into(), value);
            let mut history = original.clone();
            assert!(bind_settled_batch(&mut history, &changed).is_none());
            assert_eq!(history, original);
        }
        for (old, new) in [
            ("success", "failed"),
            ("read", "edit"),
            ("attempt a", "attempt b"),
            ("c6", "c8"),
            ("@e6", "@e8"),
            ("principal p", "principal other"),
        ] {
            let mut history = original.clone();
            history[0].text = history[0].text.replace(old, new);
            assert!(bind_settled_batch(&mut history, &event).is_none());
            assert_eq!(history[2], original[2]);
        }
        let mut out_of_order = original.clone();
        out_of_order.swap(0, 1);
        assert!(bind_settled_batch(&mut out_of_order, &event).is_none());

        let mut writer = output(8);
        writer.text = writer.text.replace("read", "edit").replace(
            "(tool-status success)",
            "(actor System-Executor) (kind tool_output) (topic chat/tool_output) (tool-status success)",
        );
        let change = PromptCacheStructuredDelta {
            source_sequence: 7,
            observation_id: "file_change_7".into(),
            source_observation_id: None,
            kind: PromptCacheDeltaKind::Observation,
            covered_assistant_call_id: None,
            text: "(context-delta (inbox-append (observation (ref @e7) (session s)
                (kind file_change) (topic chat/file_change) (actor System-CodingTools))))"
                .into(),
        };
        let mixed = [output(6), change, writer, original[2].clone()];
        let mut success = mixed.clone();
        bind_settled_batch(&mut success, &event).unwrap();
        assert_eq!(success[..3], mixed[..3]);
        assert!(success[3].text.contains("(settled-outputs @e6 @e8)"));
        for (old, new) in [
            ("session s", "session other"),
            ("System-CodingTools", "User"),
            ("chat/file_change", "chat/user_message"),
            ("@e7", "@e8"),
        ] {
            let mut history = mixed.clone();
            history[1].text = history[1].text.replace(old, new);
            assert!(bind_settled_batch(&mut history, &event).is_none());
        }
        let mut failed = mixed.clone();
        failed[2].text = failed[2].text.replace("success", "skipped");
        assert!(bind_settled_batch(&mut failed, &event).is_none());
        let mut no_writer = mixed.clone();
        no_writer[2] = output(8);
        assert!(bind_settled_batch(&mut no_writer, &event).is_none());
    }

    fn row(peer: &str) -> SExpr {
        crate::sexpr::parse(&format!(
            "(context (kernel (active-session me))
        (session-directory (session (id me) (last-activity now) (active-activations live))
          (session (id p) (projection full) (principals a) (last-activity {peer}))))"
        ))
        .unwrap()
    }
    #[test]
    fn waiting_schedule_inherits_only_unchanged_peers_and_outcomes() {
        let text = "(context (kernel (thread-scheduler (threads
            (thread (id alarm) (lifecycle open) (phase waiting) (delivery none))
            (thread (id t) (phase running))
            (thread (id old) (lifecycle completed) (phase idle) (delivery none) (result ok)))
            (thread-groups) (queue (scheduled (id x) (status queued) (thread alarm)))))
            (evaluate (thread (id t))))";
        let seed = crate::sexpr::parse(text).unwrap();
        let matches = |from: &str, to: &str| {
            stable_schedule(
                &seed,
                &crate::sexpr::parse(&text.replace(from, to)).unwrap(),
            )
        };
        assert!(matches("(id t)", "(id new)"));
        for (from, to) in [
            ("waiting", "running"),
            ("delivery none", "delivery pending"),
            ("result ok", "result changed"),
            ("thread alarm", "thread t"),
            ("(id x)", "(id y)"),
            ("(scheduled (id x) (status queued) (thread alarm))", ""),
            ("(thread-groups)", "(thread-groups (group (id x)))"),
            (
                "(thread (id alarm) (lifecycle open) (phase waiting) (delivery none))",
                "",
            ),
        ] {
            assert!(!matches(from, to), "{from}");
        }
    }

    #[test]
    fn only_authorized_idle_peer_time_can_be_folded() {
        let seed = row("2026-01-01T00:00:01Z");
        let now = row("2026-01-01T00:00:02Z");
        assert!(IdleActivity::between(&seed, &now).is_some());
        for (before, after) in [
            ("principals a", "principals b"),
            ("projection full", "projection metadata-only"),
            ("id p", "id q"),
            ("principals a)", "principals a) (active-activations other)"),
            ("principals a)", "principals a) (grant read)"),
            ("2026-01-01T00:00:02Z", "garbage"),
        ] {
            let changed = crate::sexpr::parse(&now.to_string().replace(before, after)).unwrap();
            assert!(IdleActivity::between(&seed, &changed).is_none(), "{after}");
        }
    }
    #[test]
    fn mind_version_inheritance_preserves_warning_and_rejects_false_proof() {
        let block = PromptCacheStructuredDelta {
            source_sequence: 8,
            kind: PromptCacheDeltaKind::MindAppend,
            observation_id: "mind:2".into(),
            source_observation_id: None,
            covered_assistant_call_id: None,
            text: "(context-delta (operation append-mind) (from-version 1) (to-version 2))".into(),
        };
        let tail=ModelTextPart{
            text:"\n(context-delta (operation set-active-evaluation) (kernel (version 2) (context-pressure (level warning))))".into(),
            cache_boundary_after:false,cache_boundary_candidate_after:false,
        };
        let mut correct = tail.clone();
        inherit_version(std::slice::from_ref(&block), &mut correct).unwrap();
        assert!(correct.text.contains("(level warning)") && !correct.text.contains("(version 2)"));
        for bad in [
            PromptCacheStructuredDelta {
                kind: PromptCacheDeltaKind::Observation,
                ..block.clone()
            },
            PromptCacheStructuredDelta {
                observation_id: "mind:3".into(),
                ..block.clone()
            },
            PromptCacheStructuredDelta {
                text: block.text.replace("to-version 2", "to-version 3"),
                ..block
            },
        ] {
            let mut candidate = tail.clone();
            assert!(inherit_version(&[bad], &mut candidate).is_none());
            assert_eq!(tail.text, candidate.text);
        }
    }

    #[test]
    fn fresh_turn_is_proved_against_the_full_entry_and_live_patch() {
        let base = "(turn-control (attempt 1) (context-transactions-used 0) (context-transactions-limit 2) (context-tx-available true) (phase work))";
        let parse = |s: &str| crate::sexpr::parse(s).unwrap();
        let start = turn_start(&parse(base), false).unwrap();
        let patch="(patch-turn-control (attempt 1) (context-transactions-used 0) (context-tx-available true) (phase work))";
        assert_eq!(turn_start(&parse(patch), true), Some(start.clone()));
        for (field, value) in [
            ("attempt 1", "attempt 2"),
            ("phase work", "phase critical-maintenance"),
            ("phase work", "phase work) (unknown 1"),
            ("context-transactions-used 0", "context-transactions-used 1"),
            ("context-tx-available true", "context-tx-available false"),
        ] {
            assert!(turn_start(&parse(&patch.replace(field, value)), true).is_none());
        }
        assert!(turn_start(
            &parse(&base.replace("transactions-limit 2", "transactions-limit 0")),
            false
        )
        .is_none());
    }
}
