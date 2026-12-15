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
const STEP_RULE: &str = "Only a final input-step or tool-step updates evaluate. @current is its bound thread and root-input, never the most recent thread. Steps give event, local time and clock tick. Inherit seed format. Runtime binds delivery. Only for a final tool-step with annotations on, the trailing steps of that execution are eligible and Runtime verified their calls' supplied _morphz fields as accepted (execution.progress, execution.title, intent in that order when present). An input-step starts a new root with no eligible tool refs. Earlier steps are history without receipts or authority. A later explicit evaluation overrides steps.";

#[derive(PartialEq)]
struct Step {
    binding: SExpr,
    event: SExpr,
}

fn one_thread(kernel: &SExpr) -> Option<&SExpr> {
    let scheduler = named_form(kernel, "thread-scheduler")?;
    only(scheduler, &["threads", "thread-groups", "queue"])?;
    let [row] = children(named_form(scheduler, "threads")?)? else {
        return None;
    };
    if !children(named_form(scheduler, "queue")?)?.is_empty()
        || !children(named_form(scheduler, "thread-groups")?)?.is_empty()
        || atom(row, &["phase"])? != "running"
        || atom(row, &["lifecycle"])? != "open"
    {
        return None;
    }
    Some(row)
}

// Derive from the immutable, already visibility-checked event and the
// adjacent canonical TurnEntry. No lookup of old thread state or guessing
// from the last message. A batch, deferred wake or foreign root cannot bind.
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
    let row = if !tool && named_form(kernel, "thread-scheduler").is_none() {
        // The Chat projection has no work scheduler. Its verified
        // evaluate/thread and root-turn are still present.
        None
    } else {
        Some(one_thread(kernel)?)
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
    let event = format!("@e{}", fact.source_sequence);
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
    let kind = if tool {
        "chat/tool_output"
    } else {
        "chat/user_message"
    };
    if entry.observation_id != format!("turn-entry:{root}:{}", atom(active, &["id"])?)
        || atom(active, &["id"])? != atom(scope, &["activation", "id"])?
        || atom(active, &["trigger", "event"])? != event
        || atom(active, &["trigger", "kind"])? != kind
        || atom(signal, &["observation-ref"])? != event
        || atom(signal, &["kind"])? != kind
        || atom(kernel, &["wake", "event"])? != event
        || atom(kernel, &["wake", "visible-in-inbox"])? != "true"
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
    let fields = vec![
        delta_atom(event),
        delta_atom(atom(
            form,
            &["evaluation-environment", "local-time", "current"],
        )?),
        delta_pair(
            "tick",
            delta_atom(atom(kernel, &["cognitive-clock", "tick"])?),
        ),
    ];
    Some(Step {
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

pub(super) fn project_steps(parts: &mut [ModelTextPart], history: &[PromptCacheStructuredDelta]) {
    let mut facts = parts.iter_mut();
    let mut prior = None;
    let mut explained = false;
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
    if let Some(state) = named_form(&current, "observation-state") {
        place_current_state(parts, history, state)?;
    }
    let mut result = segmented_text_message("user", segmented).ok()?;
    result.name = Some(crate::llm::MODEL_APPEND_DELTA_NAME.into());
    Some(result)
}

/// Only the sparse usage of a still-visible tool output can be appended.
/// The latest canonical table was already matched against the seed and
/// live observations by RecalledOutputs. Never replay other historical
/// fields, even if they once appeared in a valid TurnEntry.
fn place_current_state(
    parts: &mut [ModelTextPart],
    history: &[PromptCacheStructuredDelta],
    state: &SExpr,
) -> Option<()> {
    let mut index = parts.len().checked_sub(
        history
            .iter()
            .filter(|d| d.kind != PromptCacheDeltaKind::TurnEntry)
            .count(),
    )?;
    let mut visible = HashSet::new();
    let mut applied = HashMap::new();
    // Never drop an explicit state merely because an older row happens
    // to match. The last canonical entry must contain this exact view.
    let mut matches_current = false;
    for (i, entry) in history.iter().enumerate() {
        if entry.kind != PromptCacheDeltaKind::TurnEntry {
            if entry.kind == PromptCacheDeltaKind::ToolOutput {
                visible.insert(format!("@e{}", entry.source_sequence));
            }
            index += 1;
            continue;
        }
        let full = crate::sexpr::parse(&entry.text).ok()?;
        let Some(snapshot) = named_form(&full, "observation-state") else {
            if !applied.is_empty() {
                return None;
            }
            continue;
        };
        let mut seen = HashSet::new();
        let mut changes = Vec::new();
        for row in children(snapshot)? {
            let reference = atom(row, &["ref"])?;
            // The seed already carries the other (unchanged) rows.
            if !visible.contains(reference) {
                continue;
            }
            if form_name(row)? != "state" || !seen.insert(reference) {
                return None;
            }
            only(row, &["ref", "usage"])?;
            let usage = named_form(row, "usage")?;
            only(
                usage,
                &[
                    "recall-count-total",
                    "recall-count-recent",
                    "last-recalled-seq",
                ],
            )?;
            let total = atom(usage, &["recall-count-total"])?.parse::<u64>().ok()?;
            let last = atom(usage, &["last-recalled-seq"])?.parse::<u64>().ok()?;
            if named_form(usage, "recall-count-recent").is_some()
                && atom(usage, &["recall-count-recent"])?.parse::<u64>().ok()? > total
            {
                return None;
            }
            if total == 0
                || last <= reference.strip_prefix("@e")?.parse::<u64>().ok()?
                || last > entry.source_sequence
            {
                return None;
            }
            if let Some(previous) = applied.get(reference) {
                if previous == row {
                    continue;
                }
                if total
                    < atom(previous, &["usage", "recall-count-total"])?
                        .parse::<u64>()
                        .ok()?
                    || last
                        < atom(previous, &["usage", "last-recalled-seq"])?
                            .parse::<u64>()
                            .ok()?
                {
                    return None;
                }
            }
            applied.insert(reference.to_owned(), row.clone());
            changes.push(row.clone());
        }
        if seen.len() != applied.len() {
            return None;
        }
        if !changes.is_empty() {
            let fact = history.get(i.checked_sub(1)?)?;
            let stamp = describe(fact, entry, &full, None)?;
            let part = parts.get_mut(index.checked_sub(1)?)?;
            let offset = part.text.strip_suffix(&format!("\n{}", stamp.event))?.len();
            let update = delta_list("recall-usage", changes);
            let rule = delta_pair(
                "rule",
                delta_atom("Replace only these observations' usage. Latest per ref wins."),
            );
            part.text.insert_str(
                offset,
                &format!("\n(context-delta (operation update-recall-usage) {rule} {update})"),
            );
        }
        matches_current = i + 1 == history.len() && snapshot == state;
    }
    (!applied.is_empty() && matches_current).then_some(())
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
            "operation",
            "observation-state",
            "patch-session",
            "kernel",
            "evaluation-environment",
            "patch-evaluate",
        ],
    )?;
    // A Mind transaction can also modify observation protection and order.
    // Leave that case to the explicit evaluation. With no Mind transition
    // delta_refresh already proved each new usage row against a visible,
    // unretired tool result in this same segment.
    if named_form(current, "observation-state").is_some()
        && history
            .iter()
            .any(|d| d.kind == PromptCacheDeltaKind::MindAppend)
    {
        return None;
    }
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
        if has_scheduler && atom(one_thread(kernel)?, &["session"])? != session {
            return None;
        }
        return (last.observation_id == root
            && reference == event
            && refs.is_empty()
            && receipt.is_none()
            && named_form(kernel, "patch-turn-control").is_none()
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
    let control = named_form(kernel, "patch-turn-control")?;
    if atom(control, &["phase"])? != "work"
        || atom(control, &["checkpoint-due"])? != "false"
        || atom(control, &["context-tx-available"])? != "true"
        || atom(control, &["context-transactions-used"])? != "0"
        || atom(kernel, &["wake", "tool"])? == "context_tx"
        || annotations != receipt.is_some()
    {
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
    for pair in history.rchunks_exact(2) {
        let [result, entry] = pair else { return None };
        if result.kind != PromptCacheDeltaKind::ToolOutput
            || entry.kind != PromptCacheDeltaKind::TurnEntry
            || !entry
                .observation_id
                .starts_with(&format!("turn-entry:{root}:"))
        {
            break;
        }
        if &step(result, entry)?.binding != binding {
            return None;
        }
        let output = crate::sexpr::parse(&result.text).ok()?;
        let obs = output.get_path(&["inbox-append", "observation"])?;
        let reference = format!("@e{}", result.source_sequence);
        if atom(obs, &["tool-status"])? != "success"
            || atom(obs, &["ref"])? != reference
            || atom(obs, &["tool"])? == "context_tx"
        {
            return None;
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
    (refs.is_empty() && receipts.is_empty()).then_some(())
}
