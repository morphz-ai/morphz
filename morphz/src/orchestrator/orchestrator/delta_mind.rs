//! Proof for crossing a Mind version in the optional Delta encoding.
//! The current authorized projection supplies all text. Runtime tool receipts
//! only attest which changes happened, never what to show the model.
use super::*;
use crate::orchestrator::context::ContextCommit;
use std::collections::BTreeMap;

#[derive(Default)]
pub(in crate::orchestrator::orchestrator) struct MindAdditions {
    versions: BTreeMap<u64, Rows>,
    // A version without added rows is only a candidate. It requires proof
    // from canonical transactions, never just matching visible text.
    retirement_span: Option<(u64, u64)>,
    references: HashMap<String, usize>,
    source_ids: HashMap<String, String>,
}

#[derive(Default)]
struct Rows {
    frames: Vec<SExpr>,
    relations: Vec<SExpr>,
    checkpoints: Vec<SExpr>,
}

fn children(form: &SExpr) -> Option<&[SExpr]> {
    let SExpr::List(items) = form else {
        return None;
    };
    items.get(1..)
}

fn field<'a>(row: &'a SExpr, key: &str) -> Option<&'a str> {
    let SExpr::Atom(value) = row.get_path(&[key])? else {
        return None;
    };
    Some(value)
}

/// A first revision may have the lossless renderer shorthand. A partial,
/// duplicate or mixed representation must not weaken the append proof.
fn first_version(row: &SExpr) -> Option<u64> {
    let n = children(row)?
        .iter()
        .filter(|v| {
            matches!(
                form_name(v),
                Some("created-version" | "updated-version" | "revision" | "v1")
            )
        })
        .count();
    let canonical = |s: &str| s.parse::<u64>().ok().filter(|v| v.to_string() == s);
    if let Some(v) = field(row, "v1") {
        return if n == 1 { canonical(v) } else { None };
    }
    let created = field(row, "created-version")?;
    if n != 3 || field(row, "updated-version")? != created || field(row, "revision")? != "1" {
        return None;
    }
    canonical(created)
}

struct MindRows<'a> {
    frames: &'a [SExpr],
    relations: &'a [SExpr],
    checkpoints: &'a [SExpr],
}

fn rows(mind: &SExpr) -> Option<MindRows<'_>> {
    let items = children(mind)?;
    let n = items
        .iter()
        .take_while(|row| form_name(row) == Some("frame"))
        .count();
    let mut tail = items[n..].iter().peekable();
    let relations = match tail.next_if(|item| form_name(item) == Some("relations")) {
        Some(section) => children(section)?,
        None => &[],
    };
    let checkpoints = match tail.next_if(|item| form_name(item) == Some("checkpoints")) {
        Some(section) => children(section)?,
        None => &[],
    };
    tail.next().is_none().then_some(MindRows {
        frames: &items[..n],
        relations,
        checkpoints,
    })
}

// Remove only the derived active-reference count. Recall, protection,
// freshness, provenance and every other field still compare literally.
fn without_reference_count(row: &SExpr) -> Option<(SExpr, usize)> {
    let mut result = row.clone();
    let SExpr::List(fields) = &mut result else {
        return None;
    };
    let Some(i) = crate::sexpr::find_sub_idx_in_list(fields, "usage") else {
        return Some((result, 0));
    };
    let SExpr::List(usage) = &mut fields[i] else {
        return None;
    };
    let Some(j) = crate::sexpr::find_sub_idx_in_list(usage, "referenced-by-active-frames") else {
        return Some((result, 0));
    };
    let SExpr::List(count) = usage.remove(j) else {
        return None;
    };
    let [_, SExpr::Atom(value)] = count.as_slice() else {
        return None;
    };
    let count = value.parse().ok()?;
    if usage.len() == 1 {
        fields.remove(i);
    }
    Some((result, count))
}

impl MindAdditions {
    pub(super) fn project(
        base: &SExpr,
        view: &SExpr,
        from: u64,
        to: u64,
        retired_count: usize,
    ) -> Option<Self> {
        let distance = to.checked_sub(from)?;
        if distance == 0
            || field(named_form(base, "kernel")?, "version")? != from.to_string()
            || field(named_form(view, "kernel")?, "version")? != to.to_string()
        {
            return None;
        }
        let old = named_form(base, "mind")?;
        let now = named_form(view, "mind")?;
        let prior = rows(old)?;
        let MindRows {
            frames,
            relations,
            checkpoints,
        } = rows(now)?;
        if !checkpoints.starts_with(prior.checkpoints) || !relations.starts_with(prior.relations) {
            return None;
        }
        let mut plan = Self::default();
        let mut previous = from;
        // Only the visible checkpoint metadata is appendable. Dropping or
        // rolling back a checkpoint must never replay a previous snapshot.
        let mut checkpoint_ids = HashSet::new();
        for row in prior.checkpoints {
            checkpoint_ids.insert(field(row, "id")?);
        }
        for row in &checkpoints[prior.checkpoints.len()..] {
            let version: u64 = field(row, "created-version")?.parse().ok()?;
            if version <= from
                || version > to
                || version < previous
                || form_name(row) != Some("checkpoint")
                || !checkpoint_ids.insert(field(row, "id")?)
                || field(row, "frames")?.parse::<usize>().is_err()
                || field(row, "relations")?.parse::<usize>().is_err()
            {
                return None;
            }
            previous = version;
            plan.versions
                .entry(version)
                .or_default()
                .checkpoints
                .push(row.clone());
        }
        previous = from;
        for row in frames.get(prior.frames.len()..)? {
            let version = first_version(row)?;
            if version <= from
                || version > to
                || version < previous
                || named_form(row, "protected").is_some() && field(row, "protected") != Some("true")
                || ["lifecycle", "freshness"]
                    .iter()
                    .any(|k| named_form(row, k).is_some())
            {
                return None;
            }
            previous = version;
            if let Some(sources) = named_form(row, "sources") {
                for source in children(sources)? {
                    let SExpr::Atom(reference) = source else {
                        return None;
                    };
                    *plan.references.entry(reference.clone()).or_default() += 1;
                }
            }
            // Frame fan-in is implicit in the durable source edges. No
            // mutable frame state is allowed to enter an append operation.
            if named_form(row, "usage").is_some() {
                return None;
            }
            plan.versions
                .entry(version)
                .or_default()
                .frames
                .push(row.clone());
        }
        previous = from;
        for row in &relations[prior.relations.len()..] {
            let version: u64 = field(row, "created-version")?.parse().ok()?;
            if version <= from
                || version > to
                || version < previous
                || form_name(row) != Some("relation")
                || field(row, "type")? == "supersedes"
            {
                return None;
            }
            previous = version;
            plan.versions
                .entry(version)
                .or_default()
                .relations
                .push(row.clone());
        }
        // No allocation proportional to the numeric version gap.
        let missing = distance.checked_sub(plan.versions.len() as u64)?;
        if missing > 0 {
            if missing > retired_count as u64 {
                return None;
            }
            plan.retirement_span = Some((from, to));
        }

        // Compare every earlier field, including all source edges and
        // attribution. Each newly derived edge is checked against its own
        // commit in Rows::matches. Observation counters have separate proofs.
        if !frames.starts_with(prior.frames) {
            return None;
        }
        if named_form(base, "observation-state") != named_form(view, "observation-state") {
            plan.check_observation_usage(
                named_form(base, "observation-state")?,
                named_form(view, "observation-state")?,
            )?;
        }
        Some(plan)
    }

    fn check_observation_usage(&self, old: &SExpr, new: &SExpr) -> Option<()> {
        let mut prior = children(old)?.iter().peekable();
        for state in children(new)? {
            if prior.next_if(|s| *s == state).is_some() {
                continue;
            }
            let reference = field(state, "ref")?;
            let extra = *self.references.get(reference)?;
            let (plain, count) = without_reference_count(state)?;
            let initial = match prior.next_if(|s| field(s, "ref") == Some(reference)) {
                Some(row) => {
                    let (before, initial) = without_reference_count(row)?;
                    if plain != before {
                        return None;
                    }
                    initial
                }
                None if form_name(&plain) == Some("state") && children(&plain)?.len() == 1 => 0,
                _ => return None,
            };
            if count != initial.checked_add(extra)? {
                return None;
            }
        }
        prior.next().is_none().then_some(())
    }

    pub(in crate::orchestrator::orchestrator) fn supports(
        &self,
        observation: &ContextObservation,
    ) -> bool {
        context_observation_supports_delta(observation)
    }

    // Nonresident sources may already be displayed as @e... in the new
    // frame. Use only these names for checking the immutable derive receipt.
    // No new lookup, no inbox admission and no grant of an observation ref.
    pub(in crate::orchestrator::orchestrator) fn bind_source_labels(
        &mut self,
        labels: &HashMap<String, String>,
    ) -> bool {
        if self.references.is_empty() {
            return true;
        }
        for (id, label) in labels {
            if self.references.contains_key(label)
                && self.source_ids.insert(label.clone(), id.clone()).is_some()
            {
                return false;
            }
        }
        true
    }

    pub(in crate::orchestrator::orchestrator) fn has_missing_receipts(
        &self,
        events: &[Event],
    ) -> bool {
        self.retirement_span.is_some()
            || events
                .iter()
                .filter(|e| e.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(e))
                .count()
                < self.versions.len()
    }

    /// A parallel writer is deliberately outside the active tool transcript.
    /// Its transaction can justify a change already visible in this Mind, but
    /// cannot contribute arguments, user messages or tool output to the model.
    pub(in crate::orchestrator::orchestrator) fn verify_shared(
        &self,
        proof: &[Event],
        lineage: &[Event],
        req: &SessionDeltaCacheRequest<'_>,
    ) -> Option<VerifiedMind> {
        use sha2::{Digest, Sha256};
        fn value<'a>(e: &'a Event, key: &str) -> Option<&'a str> {
            e.payload.get(key)?.as_str().filter(|s| !s.is_empty())
        }
        let mut verified = self.verify_receipts(
            proof,
            req.context_observations,
            Some(req.retired_observation_ids),
        )?;
        let mut by_id = HashMap::new();
        for e in proof {
            if by_id.insert(e.id.as_str(), e).is_some() {
                return None;
            }
        }
        let scoped = lineage
            .iter()
            .filter(|e| e.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(e))
            .map(|e| (e.id.as_str(), e))
            .collect::<HashMap<_, _>>();
        let mut local_count = 0;
        let mut peer_count = 0;
        for output in proof
            .iter()
            .filter(|e| e.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(e))
        {
            let call = *by_id.get(value(output, "assistant_call_event_id")?)?;
            let receipt: ContextCommit = serde_json::from_str(value(output, "text")?).ok()?;
            let commit = *by_id.get(receipt.transaction_id.as_str())?;
            let model_attempt = value(output, "model_attempt_id")?;
            let attempt = value(output, "attempt_id")?;
            let call_id = value(output, "tool_call_id")?;
            if call.topic != "chat/assistant_call"
                || call.event_type != TYPE_AGENT_CALL
                || commit.topic != "chat/context_tx_committed"
                || commit.actor != "Agent-Context"
                || commit.event_type != crate::event::TYPE_CONTEXT_TRANSACTION
                || output.topic != "chat/tool_output"
                || call.sequence? >= commit.sequence?
                || commit.sequence? >= output.sequence?
                || output.sequence? > req.event_sequence_upper_bound
                || value(call, "attempt_id")? != attempt
                || value(call, "call_id")? != call_id
                || !value(commit, "scope_hash")?
                    .strip_prefix("sha256:")
                    .is_some_and(|h| h.len() == 64 && h.bytes().all(|c| c.is_ascii_hexdigit()))
                || commit.id
                    != format!(
                        "ctx_tx_model_{:x}",
                        Sha256::digest(model_attempt.as_bytes())
                    )
                || commit.payload.get("before_version")?.as_u64()? != receipt.before_version
                || commit.payload.get("after_version")?.as_u64()? != receipt.after_version
                || commit.payload.get("changes")? != &serde_json::to_value(&receipt.changes).ok()?
            {
                return None;
            }
            for key in [
                "root_turn_id",
                "session_id",
                "thread_id",
                "activation_id",
                "model_attempt_id",
            ] {
                let bound = value(output, key)?;
                if value(call, key)? != bound || value(commit, key)? != bound {
                    return None;
                }
            }
            if let Some(own) = scoped.get(output.id.as_str()) {
                if own.sequence != output.sequence
                    || ["text", "attempt_id", "tool_call_id"]
                        .iter()
                        .any(|k| value(own, k) != value(output, k))
                {
                    return None;
                }
                local_count += 1;
                continue;
            }
            // A missing receipt from our own root or a revoked source can
            // never be repaired by consulting the shared proof page.
            if value(output, "root_turn_id")? == req.root_turn_id
                || req.retired_observation_ids.contains(&call.id)
                || req.retired_observation_ids.contains(&output.id)
                || !verified
                    .calls
                    .remove(&(attempt.to_owned(), call_id.to_owned()))
            {
                return None;
            }
            peer_count += 1;
        }
        ((peer_count > 0 || self.retirement_span.is_some())
            && local_count == scoped.len()
            && verified.calls.len() == local_count)
            .then_some(verified)
    }

    pub(in crate::orchestrator::orchestrator) fn verify(
        &self,
        events: &[Event],
        observations: &[ContextObservation],
    ) -> Option<VerifiedMind> {
        // A tool output alone must not attest to an invisible retirement.
        if self.retirement_span.is_some() {
            return None;
        }
        self.verify_receipts(events, observations, None)
    }

    fn verify_receipts(
        &self,
        events: &[Event],
        observations: &[ContextObservation],
        retired: Option<&BTreeSet<String>>,
    ) -> Option<VerifiedMind> {
        let mut result = VerifiedMind::default();
        if self.versions.is_empty() && self.retirement_span.is_none() {
            return (!events.iter().any(|event| {
                event.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(event)
            }))
            .then_some(result);
        }
        let (mut cursor, end) = if let Some(span) = self.retirement_span {
            span
        } else {
            (
                self.versions.first_key_value()?.0.checked_sub(1)?,
                *self.versions.last_key_value()?.0,
            )
        };
        let empty = Rows::default();
        let seen = self.retirement_span.map(|_| {
            observations
                .iter()
                .map(|o| o.id.as_str())
                .collect::<HashSet<_>>()
        });
        let mut ids: HashMap<_, _> = observations
            .iter()
            .map(|o| (o.reference.as_str(), o.id.as_str()))
            .collect();
        for (label, id) in &self.source_ids {
            if ids
                .insert(label.as_str(), id.as_str())
                .is_some_and(|resident| resident != id)
            {
                return None;
            }
        }
        for event in events
            .iter()
            .filter(|e| e.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(e))
        {
            let version = cursor.checked_add(1)?;
            let receipt: ContextCommit =
                serde_json::from_str(event.payload.get("text")?.as_str()?).ok()?;
            if version > end
                || receipt.after_version != version
                || receipt.before_version != cursor
                || receipt.transaction_id.is_empty()
            {
                return None;
            }
            let rows = match self.versions.get(&version) {
                Some(rows) if rows.matches(&receipt, &ids) => rows,
                // Only observation retirement may be projected as a version
                // advance with no added rows. The caller independently checks
                // the Seed, prior deltas, paired outputs and visible sources.
                None if !receipt.changes.is_empty()
                    && retired.zip(seen.as_ref()).is_some_and(|(set, visible)| {
                        receipt.changes.iter().all(|c| {
                            c.operation == "retire"
                                && !c.target.is_empty()
                                && set.contains(&c.target)
                                && !visible.contains(c.target.as_str())
                        })
                    }) =>
                {
                    &empty
                }
                _ => return None,
            };
            cursor = version;
            let key = (
                event.payload.get("attempt_id")?.as_str()?.to_owned(),
                event.payload.get("tool_call_id")?.as_str()?.to_owned(),
            );
            if !result.calls.insert(key) {
                return None;
            }
            let mut fields = vec![
                delta_pair("operation", delta_atom("append-mind")),
                delta_pair("from-version", delta_atom(receipt.before_version)),
                delta_pair("to-version", delta_atom(version)),
            ];
            fields.extend(rows.frames.iter().cloned());
            if !rows.relations.is_empty() {
                fields.push(delta_list("relations", rows.relations.clone()));
            }
            if !rows.checkpoints.is_empty() {
                fields.push(delta_pair(
                    "checkpoint-encoding",
                    delta_atom("Append these checkpoint entries to mind.checkpoints in order."),
                ));
                fields.push(delta_list("checkpoints", rows.checkpoints.clone()));
            }
            result.blocks.push(PromptCacheStructuredDelta {
                kind: PromptCacheDeltaKind::MindAppend,
                source_sequence: event.sequence?,
                observation_id: format!("mind:{version}"),
                source_observation_id: None,
                covered_assistant_call_id: None,
                text: delta_list("context-delta", fields).to_string(),
            });
        }
        (cursor == end).then_some(result)
    }
}

#[derive(Default)]
pub(in crate::orchestrator::orchestrator) struct VerifiedMind {
    pub(in crate::orchestrator::orchestrator) blocks: Vec<PromptCacheStructuredDelta>,
    pub(in crate::orchestrator::orchestrator) calls: HashSet<(String, String)>,
}

impl Rows {
    fn matches(&self, commit: &ContextCommit, ids: &HashMap<&str, &str>) -> bool {
        fn resolve<'a>(id: &'a str, ids: &HashMap<&str, &'a str>) -> &'a str {
            ids.get(id).copied().unwrap_or(id)
        }
        let mut frames = self.frames.iter();
        let mut relations = self.relations.iter();
        let mut checkpoints = self.checkpoints.iter();
        // A fresh frame may be created and protected atomically. Require
        // exactly the corresponding protect after creation in this receipt.
        let mut protections = HashSet::new();
        commit
            .changes
            .iter()
            .all(|change| match change.operation.as_str() {
                "create" | "derive" => frames.next().is_some_and(|frame| {
                    if field(frame, "id") != Some(change.target.as_str()) {
                        return false;
                    }
                    if field(frame, "protected") == Some("true")
                        && !protections.insert(change.target.as_str())
                    {
                        return false;
                    }
                    match (change.operation.as_str(), named_form(frame, "sources")) {
                        ("create", None) => change.detail.is_none(),
                        ("derive", Some(sources)) => {
                            let Some(sources) = children(sources) else {
                                return false;
                            };
                            let ids = sources
                                .iter()
                                .map(|source| match source {
                                    SExpr::Atom(id) => Some(resolve(id, ids)),
                                    _ => None,
                                })
                                .collect::<Option<Vec<_>>>();
                            ids.is_some_and(|ids| {
                                !ids.is_empty()
                                    && change.detail.as_deref() == Some(ids.join(",").as_str())
                            })
                        }
                        _ => false,
                    }
                }),
                "protect" => protections.remove(change.target.as_str()),
                "checkpoint" => checkpoints.next().is_some_and(|row| {
                    field(row, "id") == Some(change.target.as_str())
                        && field(row, "frames").is_some_and(|count| {
                            change.detail.as_deref() == Some(format!("frames={count}").as_str())
                        })
                }),
                "relate" => relations.next().is_some_and(|row| {
                    let (Some(subject), Some(kind), Some(object)) = (
                        field(row, "subject"),
                        field(row, "type"),
                        field(row, "object"),
                    ) else {
                        return false;
                    };
                    resolve(subject, ids) == change.target
                        && change.detail.as_deref()
                            == Some(format!("{kind} {}", resolve(object, ids)).as_str())
                }),
                _ => false,
            })
            && frames.next().is_none()
            && relations.next().is_none()
            && checkpoints.next().is_none()
            && protections.is_empty()
    }
}

#[test]
fn first_revision_proof_rejects_mixed_duplicate_and_changed_versions() {
    use crate::sexpr::parse;
    for fields in [
        "(v1 7)",
        "(revision 1) (created-version 7) (updated-version 7)",
    ] {
        assert_eq!(
            first_version(&parse(&format!("(frame (id a) {fields})")).unwrap()),
            Some(7)
        );
    }
    for fields in [
        "(v1 7) (v1 8)",
        "(v1 7) (revision 2)",
        "(v1 07)",
        "(v1 7 8)",
        "(revision 1) (created-version 7) (updated-version 8)",
    ] {
        assert_eq!(
            first_version(&parse(&format!("(frame (id a) {fields})")).unwrap()),
            None
        );
    }
}
