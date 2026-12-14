//! Proof for crossing a Mind version in the optional Delta encoding.
//! The current authorized projection supplies all text. Runtime tool receipts
//! only attest which changes happened, never what to show the model.
use super::*;
use crate::orchestrator::context::{ContextCommit, ContextUsage};
use std::collections::BTreeMap;

#[derive(Default)]
pub(in crate::orchestrator::orchestrator) struct MindAdditions {
    versions: BTreeMap<u64, Rows>,
    references: HashMap<String, usize>,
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
        forms: &mut Vec<SExpr>,
    ) -> Option<Self> {
        let distance = to.checked_sub(from)?;
        if distance == 0
            || distance >= MAX_DELTA_BLOCKS as u64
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
            let version: u64 = field(row, "created-version")?.parse().ok()?;
            if version <= from
                || version > to
                || version < previous
                || field(row, "updated-version")? != version.to_string()
                || field(row, "revision")? != "1"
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
            // Later derives may change usage. Keep historical additions
            // immutable and express the current count in the evaluation.
            plan.versions
                .entry(version)
                .or_default()
                .frames
                .push(without_reference_count(row)?.0);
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
        if plan.versions.len() as u64 != distance {
            return None;
        }

        let mut usage = Vec::new();
        for (i, row) in frames.iter().enumerate() {
            let id = field(row, "id")?;
            let extra = plan.references.get(id).copied().unwrap_or_default();
            let before = prior.frames.get(i);
            if extra == 0 {
                if before.is_some_and(|v| v != row)
                    || (before.is_none() && named_form(row, "usage").is_some())
                {
                    return None;
                }
                continue;
            }
            let (plain, count) = without_reference_count(row)?;
            let initial = match before {
                Some(original) => {
                    let (old, initial) = without_reference_count(original)?;
                    if old != plain {
                        return None;
                    }
                    initial
                }
                None => 0,
            };
            if count != initial.checked_add(extra)? {
                return None;
            }
            usage.push(delta_list(
                "frame",
                vec![
                    delta_pair("id", delta_atom(id)),
                    named_form(row, "usage")?.clone(),
                ],
            ));
        }
        if !usage.is_empty() {
            forms.push(delta_list("frame-usage", usage));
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

    // A referenced appended Observation still has no seed state. It is safe
    // only when its entire usage is accounted for by this segment's derives.
    pub(in crate::orchestrator::orchestrator) fn supports(
        &self,
        observation: &ContextObservation,
    ) -> bool {
        context_observation_is_reusable(observation)
            && observation.usage
                == ContextUsage {
                    referenced_by_active_frames: self
                        .references
                        .get(&observation.reference)
                        .copied()
                        .unwrap_or_default(),
                    ..Default::default()
                }
    }

    pub(in crate::orchestrator::orchestrator) fn has_missing_receipts(
        &self,
        events: &[Event],
    ) -> bool {
        events
            .iter()
            .filter(|e| e.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(e))
            .count()
            < self.versions.len()
    }

    pub(in crate::orchestrator::orchestrator) fn verify(
        &self,
        events: &[Event],
        observations: &[ContextObservation],
    ) -> Option<VerifiedMind> {
        let mut result = VerifiedMind::default();
        if self.versions.is_empty() {
            return (!events.iter().any(|event| {
                event.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(event)
            }))
            .then_some(result);
        }
        let mut versions = self.versions.iter();
        let ids: HashMap<_, _> = observations
            .iter()
            .map(|o| (o.reference.as_str(), o.id.as_str()))
            .collect();
        for event in events
            .iter()
            .filter(|e| e.event_type == TYPE_TOOL_OUTPUT && context_tx_output_succeeded(e))
        {
            let (&version, rows) = versions.next()?;
            let receipt: ContextCommit =
                serde_json::from_str(event.payload.get("text")?.as_str()?).ok()?;
            if receipt.after_version != version
                || receipt.before_version.checked_add(1)? != version
                || receipt.transaction_id.is_empty()
                || !rows.matches(&receipt, &ids)
            {
                return None;
            }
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
        versions.next().is_none().then_some(result)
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
