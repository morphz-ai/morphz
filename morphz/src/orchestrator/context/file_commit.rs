//! Select one owner of a file mutation body in an already admitted batch.
//! No history lookup or text matching. Preserve both durable receipts.
use super::{ContextObservation, Event};
use crate::event::{TYPE_AGENT_CALL, TYPE_FILE_CHANGE, TYPE_TOOL_OUTPUT};
use crate::llm::ToolCall;
use crate::tool::file_commit::{Arguments, Body, Link};
use std::{borrow::Cow, collections::HashMap};

#[derive(Debug, Clone)]
pub(crate) enum Evidence {
    Committed(Link),
    /// event_text selected the typed tool_calls array itself. A progress
    /// message, typed page or partial projection cannot stand in for it.
    Calls {
        attempt: String,
        calls: Vec<(String, Arguments)>,
    },
}

impl Evidence {
    pub(super) fn from_event(event: &Event) -> Option<Box<Self>> {
        let p = &event.payload;
        let field = |key: &str| p.get(key)?.as_str().filter(|s| !s.is_empty());
        if event.event_type == TYPE_AGENT_CALL
            && event.topic == "chat/assistant_call"
            && event.actor == "Agent-Morphz"
            && field("text").is_none()
            && ["attachments", "references"].iter().all(|k| {
                p.get(*k)
                    .and_then(|v| v.as_array())
                    .is_none_or(Vec::is_empty)
            })
        {
            let mut calls = Vec::new();
            let mut ids = std::collections::HashSet::new();
            for item in p.get("tool_calls")?.as_array()? {
                let id = item.get("id")?.as_str()?;
                if !ids.insert(id) {
                    return None;
                }
                if item.get("type")?.as_str()? != "function" {
                    continue;
                }
                let fun = item.get("function")?;
                if let Some(proof) = Arguments::from_call(
                    fun.get("name")?.as_str()?,
                    fun.get("arguments")?.as_str()?,
                ) {
                    calls.push((id.to_owned(), proof));
                }
            }
            if calls.is_empty() {
                return None;
            }
            return Some(Box::new(Self::Calls {
                attempt: field("attempt_id")?.into(),
                calls,
            }));
        }
        let link: Link = serde_json::from_value(p.get("file_commit_v1")?.clone()).ok()?;
        if link.job.is_empty()
            || link.call.is_empty()
            || link.attempt.is_empty()
            || link.event.is_empty()
        {
            return None;
        }
        let (name, operation) = link.body.identity();
        let trusted = match (
            event.event_type.as_str(),
            event.topic.as_str(),
            event.actor.as_str(),
        ) {
            (TYPE_FILE_CHANGE, "chat/file_change", "System-CodingTools") => {
                event.id == link.event
                    && operation == field("operation")?
                    && link.path == field("path")?
                    && link.before.as_deref() == field("before_sha256")
                    && link.after == field("after_sha256")?
                    && link.bytes as u64 == p.get("bytes_after")?.as_u64()?
            }
            (TYPE_TOOL_OUTPUT, "chat/tool_output", "System-Executor") => {
                name == field("tool_name")?
                    && field("tool_status")? == "success"
                    && link.job == field("execution_job_id")?
                    && link.call == field("tool_call_id")?
                    && link.attempt == field("attempt_id")?
                    && p.get("model_attachments").is_none()
            }
            _ => false,
        };
        trusted.then(|| Box::new(Self::Committed(link)))
    }
}

#[derive(Default)]
struct Pair<'a> {
    link: Option<&'a Link>,
    change: Option<&'a ContextObservation>,
    result: Option<(&'a ContextObservation, Option<&'a ToolCall>)>,
    ambiguous: bool,
}

fn complete(row: &ContextObservation) -> bool {
    !row.truncated
        && row.representation == "full"
        && row.sequence > 0
        && row.session_id.is_some()
        && row.reference == format!("@e{}", row.sequence)
        && row.io_message.is_none()
        && row.session_io.is_none()
        && row.io_page.is_none()
}

fn same_scope(a: &ContextObservation, b: &ContextObservation) -> bool {
    a.session_id == b.session_id
        && a.turn == b.turn
        && (a.principal_id.is_none() || a.principal_id == b.principal_id)
}

impl<'a> Pair<'a> {
    fn add(&mut self, link: &'a Link, row: &'a ContextObservation, call: Option<&'a ToolCall>) {
        self.ambiguous |= !complete(row) || self.link.replace(link).is_some_and(|old| old != link);
        self.ambiguous |= match row.kind.as_str() {
            TYPE_FILE_CHANGE => row.id != link.event || self.change.replace(row).is_some(),
            TYPE_TOOL_OUTPUT => self.result.replace((row, call)).is_some(),
            _ => true,
        };
    }

    fn verified(&self) -> Option<(&'a ContextObservation, &'a ContextObservation)> {
        let change = self.change?;
        let (output, _) = self.result?;
        (!self.ambiguous
            && change.sequence < output.sequence
            && same_scope(change, output)
            && verified_result(output, self.link?))
        .then_some((change, output))
    }
}

// Only typed, unambiguous local commits admitted to this context may share
// a wire envelope. Their event IDs and lifetimes remain independent.
pub(crate) fn receipt_changes(rows: &[ContextObservation]) -> HashMap<u64, u64> {
    let mut jobs = HashMap::<&str, Pair>::new();
    for row in rows {
        if let Some(Evidence::Committed(link)) = row.file_evidence.as_deref() {
            jobs.entry(&link.job).or_default().add(link, row, None);
        }
    }
    jobs.into_values()
        .filter_map(|pair| {
            let (change, output) = pair.verified()?;
            Some((output.sequence, change.sequence))
        })
        .collect()
}

fn verified_result(output: &ContextObservation, link: &Link) -> bool {
    output.caused_by.as_deref() == Some(link.call.as_str())
        && output.tool_name.as_deref() == Some(link.body.identity().0)
        && output.tool_status.as_deref() == Some("success")
        && output.output_empty == Some(false)
        && output.id == format!("output_{}_{}", link.attempt, link.call)
}

#[derive(Default)]
pub(crate) struct FileViews(HashMap<u64, String>);

impl FileViews {
    /// Delta supplies its typed tool-call directly. Full/Seed can only
    /// borrow arguments from a complete, visible assistant call. Duplicate
    /// identities fail closed even if their contents happen to be identical.
    pub(crate) fn for_batch<'a>(
        rows: impl Iterator<Item = (&'a ContextObservation, Option<&'a ToolCall>)>,
    ) -> Self {
        let mut jobs = HashMap::<&str, Pair>::new();
        let mut sources = HashMap::new();
        for (row, call) in rows {
            match row.file_evidence.as_deref() {
                Some(Evidence::Calls { attempt, calls }) if complete(row) => {
                    for (id, args) in calls {
                        sources
                            .entry((attempt.as_str(), id.as_str()))
                            .and_modify(|slot| *slot = None)
                            .or_insert(Some((row, args)));
                    }
                }
                Some(Evidence::Committed(link)) => {
                    jobs.entry(&link.job).or_default().add(link, row, call);
                }
                _ => {}
            }
        }
        let mut views = Self::default();
        for pair in jobs.into_values().filter(|pair| !pair.ambiguous) {
            let Some(link) = pair.link else { continue };
            let prior = sources
                .get(&(link.attempt.as_str(), link.call.as_str()))
                .and_then(Option::as_ref);
            views.select(link, pair, prior);
        }
        views
    }

    fn select(
        &mut self,
        link: &Link,
        pair: Pair<'_>,
        prior: Option<&(&ContextObservation, &Arguments)>,
    ) {
        let (name, operation) = link.body.identity();
        let result = match &link.body {
            Body::Edit { replacements, .. } => {
                format!("Edit succeeded: replacements={replacements}")
            }
            _ => format!("Write succeeded: operation={operation}"),
        };
        let bytes = link.bytes;
        if let Some((output, _)) = pair.result {
            if !verified_result(output, link) {
                return;
            }
            if let Some(change) = pair.change {
                if pair.verified().is_none() {
                    return;
                }
                self.0.insert(
                    output.sequence,
                    format!("{result} bytes={bytes} [file change {}]", change.reference),
                );
            }
        }
        let Some(primary) = pair.change.or_else(|| pair.result.map(|(row, _)| row)) else {
            return;
        };
        let (owner, coords) = match pair.result {
            Some((output, Some(call)))
                if call.id == link.call
                    && call.function.name == name
                    && call.r#type == "function" =>
            {
                (
                    output,
                    Arguments::from_call(name, &call.function.arguments)
                        .and_then(|args| args.coordinates(link)),
                )
            }
            Some((_, Some(_))) => return,
            _ => match prior {
                Some((row, args))
                    if row.sequence < primary.sequence
                        && same_scope(primary, row)
                        && pair
                            .result
                            .is_none_or(|(output, _)| same_scope(output, row)) =>
                {
                    (*row, args.coordinates(link))
                }
                _ => return,
            },
        };
        let Some(coords) = coords else { return };
        let status = if pair.change.is_some() {
            format!("File {operation} committed:")
        } else {
            format!("{result} bytes={bytes}")
        };
        let short = format!(
            "{status} path={} sha256={}\n[body in {} tool-call {}] {coords}",
            link.path, link.after, owner.reference, link.call
        );
        self.0.insert(primary.sequence, short);
    }

    pub(crate) fn view<'a>(
        &self,
        observation: &'a ContextObservation,
    ) -> Cow<'a, ContextObservation> {
        let Some(text) = self.0.get(&observation.sequence) else {
            return Cow::Borrowed(observation);
        };
        let mut rendered = observation.clone();
        // As with read/exec, original-chars and Recall describe the event.
        rendered.preview.clone_from(text);
        Cow::Owned(rendered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::OrchestratorConfig;
    use crate::llm::FunctionCall;
    use crate::memory::sqlite::SqliteStore;
    use crate::orchestrator::context::{ContextEngine, MindState, ObservationMetadata};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::sync::Arc;

    async fn rows() -> (ContextObservation, ContextObservation, ToolCall) {
        let dir = tempfile::tempdir().unwrap();
        let db = SqliteStore::new(&dir.path().join("receipt.db").to_string_lossy())
            .await
            .unwrap();
        let engine = ContextEngine::new(Arc::new(db), OrchestratorConfig::default());
        let body = "sentinel-76中文\n".repeat(60);
        let sha = format!("{:x}", Sha256::digest(body.as_bytes()));
        let link = json!({"job":"job","call":"c","attempt":"a","event":"file_change_1",
            "path":"test","before":null,"after":sha,"bytes":body.len(),"body":{"operation":"create"}});
        let mut change = Event::new(
            "file_change_1".into(),
            "System-CodingTools".into(),
            TYPE_FILE_CHANGE.into(),
            "chat/file_change".into(),
            serde_json::from_value(json!({
                "session_id":"s","principal_id":"p","path":"test","operation":"create",
                "after_sha256":sha, "bytes_after":body.len(),"text":body,
                "file_commit_v1":link
            }))
            .unwrap(),
        );
        let mut output=Event::new("output_a_c".into(),"System-Executor".into(),
            TYPE_TOOL_OUTPUT.into(),"chat/tool_output".into(),
            serde_json::from_value(json!({
                "session_id":"s","principal_id":"p","tool_name":"write","tool_status":"success",
                "file_commit_v1":link,"execution_job_id":"job","tool_call_id":"c","attempt_id":"a","output_empty":false,"text":body
            })).unwrap());
        change.sequence = Some(7);
        output.sequence = Some(11);
        let obs = |event: &Event, caused_by| {
            engine.to_observation(
                event,
                &MindState::default(),
                ObservationMetadata {
                    sequence: event.sequence.unwrap(),
                    caused_by,
                    ..Default::default()
                },
            )
        };
        let call = ToolCall {
            id: "c".into(),
            r#type: "function".into(),
            function: FunctionCall {
                name: "write".into(),
                arguments: json!({"path":"test","mode":"create","content":body}).to_string(),
            },
        };
        (obs(&change, None), obs(&output, Some("c".into())), call)
    }

    #[tokio::test]
    async fn paired_envelope_requires_both_live_unambiguous_events_of_one_job() {
        let (change, output, _) = rows().await;
        let pair = [change.clone(), output.clone()];
        assert_eq!(receipt_changes(&pair), HashMap::from([(11, 7)]));
        assert!(receipt_changes(&pair[1..]).is_empty());
        assert!(receipt_changes(&pair[..1]).is_empty());
        assert!(receipt_changes(&[change.clone(), change.clone(), output]).is_empty());
        for i in 0..6 {
            let mut bad = pair.clone();
            match i {
                0 => bad[0].file_evidence = None,
                1 => bad[1].session_id = Some("other".into()),
                2 => bad[0].truncated = true,
                3 => bad[1].caused_by = Some("other-call".into()),
                4 => bad[0].id.push('x'),
                _ => {
                    let Some(Evidence::Committed(link)) = bad[1].file_evidence.as_deref_mut()
                    else {
                        unreachable!()
                    };
                    link.job.push('x');
                }
            }
            assert!(receipt_changes(&bad).is_empty());
        }
    }

    #[tokio::test]
    async fn owner_depends_on_admitted_batch_and_exact_call() {
        let (change, output, call) = rows().await;
        let pair = |call| FileViews::for_batch([(&change, None), (&output, call)].into_iter());
        let views = pair(Some(&call));
        assert!(views
            .view(&change)
            .preview
            .contains("body in @e11 tool-call c"));
        assert!(views.view(&output).preview.contains("file change @e7"));
        assert!(change.preview.contains("sentinel-76") && output.preview.contains("sentinel-76"));
        // Full projection after a provider restart has no call to own the body.
        let full = pair(None);
        assert_eq!(full.view(&change).preview, change.preview);
        assert!(!full.view(&output).preview.contains("sentinel-76"));
        for one in [&change, &output] {
            assert!(FileViews::for_batch([(one, None)].into_iter()).0.is_empty());
        }
        // Exact arguments matter even when a very long preview has an identical beginning.
        let mut changed = call.clone();
        changed.function.arguments = call.function.arguments.replacen("sentinel", "different", 1);
        assert_eq!(pair(Some(&changed)).view(&change).preview, change.preview);
        assert!(!serde_json::to_string(&change)
            .unwrap()
            .contains("file_evidence"));
    }

    #[tokio::test]
    async fn seed_never_uses_progress_or_an_incomplete_or_invisible_call_as_a_body() {
        let (change, output, call) = rows().await;
        let mut source = change.clone();
        source.kind = TYPE_AGENT_CALL.into();
        source.id = "call_a".into();
        source.sequence = 5;
        source.reference = "@e5".into();
        source.topic = "chat/assistant_call".into();
        source.actor = "Agent-Morphz".into();
        let mut event = Event::new(
            source.id.clone(),
            source.actor.clone(),
            source.kind.clone(),
            source.topic.clone(),
            serde_json::from_value(json!({"attempt_id":"a","tool_calls":[call],"text":""}))
                .unwrap(),
        );
        source.file_evidence = Evidence::from_event(&event);
        for survivor in [&change, &output] {
            let project = |row: &ContextObservation| {
                FileViews::for_batch([(row, None), (survivor, None)].into_iter())
            };
            assert!(project(&source)
                .view(survivor)
                .preview
                .contains("body in @e5 tool-call c"));
            let mut other = source.clone();
            other.truncated = true;
            assert!(project(&other).0.is_empty());
            other.truncated = false;
            other.session_id = Some("other".into());
            assert!(project(&other).0.is_empty());
        }
        event.payload.insert("text".into(), json!("still working"));
        assert!(Evidence::from_event(&event).is_none());
        event.payload.insert("text".into(), json!(""));
        event.payload.insert("attachments".into(), json!([{}]));
        assert!(Evidence::from_event(&event).is_none());
        event.payload.remove("attachments");
        event.actor = "User".into();
        assert!(Evidence::from_event(&event).is_none());
    }

    #[tokio::test]
    async fn interleaved_identical_bodies_do_not_override_ownership() {
        let (a, ao, ac) = rows().await;
        let (mut b, mut bo, mut bc) = (a.clone(), ao.clone(), ac.clone());
        b.id = "file_change_2".into();
        b.sequence = 8;
        b.reference = "@e8".into();
        bo.id = "output_b_c".into();
        bo.sequence = 10;
        bo.reference = "@e10".into();
        for row in [&mut b, &mut bo] {
            if let Some(Evidence::Committed(link)) = row.file_evidence.as_deref_mut() {
                link.job = "job2".into();
                link.event = "file_change_2".into();
                link.attempt = "b".into();
            }
        }
        // Even the same upstream call id can occur in a different attempt.
        let views = FileViews::for_batch(
            [(&a, None), (&b, None), (&bo, Some(&bc)), (&ao, Some(&ac))].into_iter(),
        );
        assert!(views.view(&a).preview.contains("@e11") && views.view(&ao).preview.contains("@e7"));
        assert!(views.view(&b).preview.contains("@e10") && views.view(&bo).preview.contains("@e8"));
        let unpaired = FileViews::for_batch([(&a, None), (&bo, Some(&bc))].into_iter());
        assert_eq!(unpaired.view(&a).preview, a.preview);
        assert!(!unpaired.view(&bo).preview.contains("@e7"));
        assert!(
            FileViews::for_batch([(&a, None), (&a, None), (&ao, Some(&ac))].into_iter())
                .0
                .is_empty()
        );
        bc.id = "other".into();
        let views = FileViews::for_batch([(&b, None), (&bo, Some(&bc))].into_iter());
        assert_eq!(views.view(&b).preview, b.preview);
    }

    #[tokio::test]
    async fn missing_links_scope_changes_and_incomplete_results_keep_evidence() {
        let (change, output, call) = rows().await;
        let changes: &[fn(&mut ContextObservation)] = &[
            |row: &mut ContextObservation| row.file_evidence = None,
            |row| row.turn += 1,
            |row| row.id = "output_other_c".into(),
            |row| row.caused_by = Some("other".into()),
            |row| row.session_id = Some("other".into()),
            |row| row.principal_id = Some("other".into()),
            |row| row.tool_status = Some("error".into()),
            |row| row.truncated = true,
            |row| row.reference = "@e12".into(),
        ];
        for mutate in changes {
            let mut changed = output.clone();
            mutate(&mut changed);
            let views =
                FileViews::for_batch([(&change, None), (&changed, Some(&call))].into_iter());
            assert!(views.0.is_empty());
        }
    }
}
