//! Projection of an uninterrupted tool run for the Responses Delta transport.
//! The canonical TurnEntry, return binding and receipts remain in Runtime.
//! Only discard a replaceable tail when its decision inputs are accounted for.
//! No parsing of user text, file contents, tool arguments or model instructions.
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

struct Plan {
    start: usize,
    focus: SExpr,
    steps: Vec<SExpr>,
}

pub(in crate::orchestrator::orchestrator) fn append_execution_message(
    message: &Message,
    history: &[PromptCacheStructuredDelta],
) -> Option<Message> {
    if message.name.as_deref()? != crate::llm::MODEL_DELTA_TAIL_NAME {
        return None;
    }
    let mut segmented = segmented_model_text(message)?;
    let parts = &mut segmented.parts;
    let has_receipt = parts
        .last()?
        .text
        .starts_with("\n(current-response-annotations ");
    let plan = plan(parts, history, has_receipt)?;
    // Commit only after every source, control and receipt checked out.
    parts.truncate(plan.start + plan.steps.len());
    for (i, step) in plan.steps.into_iter().enumerate() {
        let text = &mut parts[plan.start + i].text;
        if i == 0 {
            text.push_str(&format!("\n{}", plan.focus));
        }
        text.push_str(&format!("\n{step}"));
    }
    let mut result = segmented_text_message("user", segmented).ok()?;
    result.name = Some(crate::llm::MODEL_APPEND_DELTA_NAME.into());
    Some(result)
}

/// Same authority, single open execution, one ordinary tool wake. The
/// seed-relative patch encoder already checked the omitted instructions,
/// caller schema, supervision, policy, model and principal for equality.
fn plan(
    parts: &[ModelTextPart],
    history: &[PromptCacheStructuredDelta],
    has_receipt: bool,
) -> Option<Plan> {
    let end = parts.len().checked_sub(1 + usize::from(has_receipt))?;
    let current = crate::sexpr::parse(parts.get(end)?.text.trim()).ok()?;
    only(
        &current,
        &[
            "patch-encoding",
            "operation",
            "patch-session",
            "kernel",
            "evaluation-environment",
            "patch-evaluate",
        ],
    )?;
    let kernel = named_form(&current, "kernel")?;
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
    let control = named_form(kernel, "patch-turn-control")?;
    let active = named_form(kernel, "patch-current-activation")?;
    let scope = named_form(&current, "patch-evaluate")?;
    let thread = named_form(scope, "thread")?;
    let id = atom(thread, &["id"])?;
    let root = atom(thread, &["origin-turn"])?;
    let root_ref = atom(scope, &["root-input", "observation-ref"])?;
    let [signal] = children(named_form(active, "signal-batch")?)? else {
        return None;
    };
    let wake = named_form(kernel, "wake")?;
    let last = history.iter().rev().nth(1)?;
    let event = format!("@e{}", last.source_sequence);
    if atom(&current, &["operation"])? != "set-active-evaluation"
        || atom(control, &["phase"])? != "work"
        || atom(control, &["checkpoint-due"])? != "false"
        || atom(control, &["context-tx-available"])? != "true"
        || atom(control, &["context-transactions-used"])? != "0"
        || atom(thread, &["kind"])? != "execution"
        || atom(active, &["trigger", "kind"])? != "chat/tool_output"
        || atom(active, &["trigger", "event"])? != event
        || atom(active, &["id"])? != atom(scope, &["activation", "id"])?
        || atom(signal, &["kind"])? != "chat/tool_output"
        || atom(signal, &["observation-ref"])? != event
        || atom(wake, &["cause"])? != "tool-output"
        || atom(wake, &["event"])? != event
        || atom(wake, &["visible-in-inbox"])? != "true"
        || atom(wake, &["tool"])? == "context_tx"
    {
        return None;
    }
    let scheduler = named_form(kernel, "thread-scheduler")?;
    only(scheduler, &["threads", "thread-groups", "queue"])?;
    let [row] = children(named_form(scheduler, "threads")?)? else {
        return None;
    };
    if !children(named_form(scheduler, "queue")?)?.is_empty()
        || !children(named_form(scheduler, "thread-groups")?)?.is_empty()
        || atom(row, &["id"])? != id
        || atom(row, &["kind"])? != "execution"
        || atom(row, &["phase"])? != "running"
        || atom(row, &["lifecycle"])? != "open"
    {
        return None;
    }
    match form_name(row)? {
        "patch-thread" => (),
        "thread"
            if atom(row, &["root-turn"])? == root
                && atom(row, &["executor"])? == "self"
                && atom(row, &["delivery"])? == "none"
                && atom(row, &["supervisor"])? == "dialogue-router" =>
        {
            ()
        }
        _ => return None,
    }
    let env = named_form(&current, "evaluation-environment")?;
    only(env, &["model-selection", "local-time", "session-io-return"])?;
    let binding = named_form(env, "session-io-return")?;
    if atom(env, &["model-selection"])? != "same-as-seed"
        || atom(binding, &["carrier"])? != "native_v3"
        || atom(binding, &["caller_format", "id"])? != "morphz.chat"
        || atom(binding, &["body_value_schema"])? != "same-as-seed"
    {
        return None;
    }
    let annotations = match atom(binding, &["annotations_enabled"])? {
        "true" => true,
        "false" => false,
        _ => return None,
    };
    let mut refs = children(named_form(binding, "annotation_observation_refs")?)?
        .iter()
        .map(|v| match v {
            SExpr::Atom(n) => Some(n.as_str()),
            _ => None,
        })
        .collect::<Option<HashSet<_>>>()?;
    let mut receipts: HashMap<&str, &SExpr> = HashMap::new();
    let mut focus = vec![
        delta_pair("thread", delta_atom(id)),
        delta_pair("root-input", delta_atom(root_ref)),
        delta_pair(
            "principal",
            delta_atom(atom(scope, &["activation", "principal"])?),
        ),
        named_form(row, "execution-target")?.clone(),
        named_form(row, "revision")?.clone(),
    ];
    if annotations != has_receipt {
        return None;
    }
    let receipt = if has_receipt {
        Some(crate::sexpr::parse(parts.last()?.text.trim()).ok()?)
    } else {
        None
    };
    if let Some(receipt) = &receipt {
        let [execution, generation, rows @ ..] = children(receipt)? else {
            return None;
        };
        if form_name(receipt)? != "current-response-annotations"
            || form_name(execution)? != "execution"
            || atom(receipt, &["execution"])? != id
            || form_name(generation)? != "generation"
        {
            return None;
        }
        focus.push(generation.clone());
        for item in rows {
            let [SExpr::Atom(source), _kind, ..] = children(item)? else {
                return None;
            };
            // Only delta_receipts' round-tripped success shorthand. Never
            // suppress diagnostics, partial acceptance or unknown rows.
            if form_name(item)? != "accepted-by-source" || receipts.insert(source, item).is_some() {
                return None;
            }
        }
    }
    let mut steps = Vec::new();
    let turn = format!("turn-entry:{root}:");
    let target = atom(row, &["execution-target"])?;
    let revision = atom(row, &["revision"])?;
    for pair in history.rchunks_exact(2) {
        let [result, entry] = pair else { return None };
        if result.kind != PromptCacheDeltaKind::ToolOutput
            || entry.kind != PromptCacheDeltaKind::TurnEntry
            || !entry.observation_id.starts_with(&turn)
        {
            break;
        }
        let reference = format!("@e{}", result.source_sequence);
        let output = crate::sexpr::parse(&result.text).ok()?;
        let obs = output.get_path(&["inbox-append", "observation"])?;
        if atom(obs, &["tool-status"])? != "success"
            || atom(obs, &["ref"])? != reference
            || atom(obs, &["tool"])? == "context_tx"
        {
            return None;
        }
        let step = crate::sexpr::parse(&entry.text).ok()?;
        // Do not retroactively attribute earlier results to a new target
        // or to another generation of the same thread.
        let bound = step.get_path(&["kernel", "thread-scheduler", "threads", "thread"])?;
        if atom(&step, &["evaluate", "thread", "id"])? != id
            || atom(&step, &["evaluate", "root-input", "observation-ref"])? != root_ref
            || atom(&step, &["evaluate", "activation", "principal"])?
                != atom(scope, &["activation", "principal"])?
            || atom(bound, &["id"])? != id
            || atom(bound, &["root-turn"])? != root
            || atom(bound, &["revision"])? != revision
            || atom(bound, &["execution-target"])? != target
            || (annotations
                && atom(bound, &["supervision", "generation"])?
                    != atom(receipt.as_ref()?, &["generation"])?)
            || atom(&step, &["kernel", "wake", "event"])? != reference
        {
            return None;
        }
        let mut fields = vec![
            delta_atom(&reference),
            delta_atom(atom(
                &step,
                &["evaluation-environment", "local-time", "current"],
            )?),
            delta_pair(
                "tick",
                delta_atom(atom(&step, &["kernel", "cognitive-clock", "tick"])?),
            ),
        ];
        if annotations {
            if !refs.remove(reference.as_str()) {
                return None;
            }
            let source = atom(&output, &["source", "ref"])?;
            fields.push(receipts.remove(source)?.clone());
        }
        steps.push(delta_list("tool-step", fields));
    }
    if steps.is_empty() || !refs.is_empty() || !receipts.is_empty() {
        return None;
    }
    steps.reverse();
    focus.push(delta_pair("rule",delta_atom("Continue only this bound thread and root-input. Each tool-step names its result, local time and clock tick. Latest step wakes this execution. Inherit seed reply format; Runtime binds delivery. Only these step refs are eligible when annotations are enabled.")));
    Some(Plan {
        start: end.checked_sub(steps.len())?,
        focus: delta_list("continue-execution", focus),
        steps,
    })
}
