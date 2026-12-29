//! References within one split request. An output can point to the call
//! in its own block. The volatile receipt tail can point back to a unique
//! source. Neither operation changes the Seed, lineage or durable evidence.
use super::*;
use crate::response_annotations::{
    AcceptedFieldReceipt, AnnotationKind, AnnotationReceipt, ExecutionScope, Protocol, ReceiptState,
};

#[path = "delta_exec.rs"]
mod exec;

#[derive(Default)]
pub(super) struct Sources {
    by_ref: HashMap<String, Option<Call>>,
    explained: bool,
    read_explained: bool,
    executions: exec::Executions,
}

struct Call {
    event: String,
    id: String,
}

// Match the whole form, including arity. New fields, other representations,
// and ambiguous keys must keep their literal encoding.
pub(super) fn fields<'a, const N: usize>(
    form: &'a SExpr,
    keys: [&str; N],
) -> Option<[&'a SExpr; N]> {
    let SExpr::List(items) = form else {
        return None;
    };
    let rows: &[_; N] = items.get(1..)?.try_into().ok()?;
    for (row, key) in rows.iter().zip(keys) {
        if form_name(row) != Some(key) {
            return None;
        }
    }
    Some(std::array::from_fn(|i| &rows[i]))
}

fn atom<'a>(row: &'a SExpr, key: &str) -> Option<&'a str> {
    unique(row, key)?;
    match row.get_path(&[key])? {
        SExpr::Atom(s) if !s.is_empty() => Some(s),
        _ => None,
    }
}

// Only inspect the typed envelope. Never search inside arguments or output.
fn unique<'a>(row: &'a SExpr, name: &str) -> Option<&'a SExpr> {
    let SExpr::List(items) = row else { return None };
    let mut found = items.iter().filter(|f| form_name(f) == Some(name));
    let field = found.next()?;
    found.next().is_none().then_some(field)
}

fn verified_result(tree: &SExpr, sequence: u64) -> Option<std::ops::Range<usize>> {
    let source = unique(tree, "source")?;
    let call = unique(source, "tool-call")?;
    let output = unique(tree, "inbox-append")?;
    let row = unique(output, "observation")?;
    let metadata = [
        delta_pair("caused-by", delta_atom(atom(call, "id")?)),
        delta_pair("tool", delta_atom(atom(call, "name")?)),
        delta_pair("kind", delta_atom("tool_output")),
        delta_pair("topic", delta_atom("chat/tool_output")),
        delta_pair("actor", delta_atom("System-Executor")),
    ];
    if form_name(tree)? != "context-delta"
        || atom(tree, "operation")? != "append-inbox-observation"
        || atom(row, "ref")? != format!("@e{sequence}")
        || atom(row, "tool-status")? != "success"
        || atom(row, "output-empty")? != "false"
        || atom(unique(row, "content")?, "representation")? != "full"
        || named_form(row, "result-of").is_some()
        || metadata
            .iter()
            .any(|f| form_name(f).and_then(|name| unique(row, name)) != Some(f))
    {
        return None;
    }
    let SExpr::List(fields) = row else {
        return None;
    };
    let start = fields.windows(metadata.len()).position(|w| w == metadata)?;
    Some(start..start + metadata.len())
}

fn reference_result(tree: &mut SExpr, sequence: u64) -> Option<()> {
    let range = verified_result(tree, sequence)?;
    let SExpr::List(fields) = tree.get_path_mut(&["inbox-append", "observation"])? else {
        return None;
    };
    fields.splice(
        range,
        [delta_pair("result-of", delta_atom("source.tool-call"))],
    );
    Some(())
}

// The CLI may have no annotation source ref. In that case the canonical
// output ID and covered call must independently prove the same association.
// Keep both the event ref and the actual tool-call ID, including for batches.
fn inline_result(delta: &PromptCacheStructuredDelta, tree: &SExpr) -> Option<SExpr> {
    verified_result(tree, delta.source_sequence)?;
    let [op, source, inbox] = fields(tree, ["operation", "source", "inbox-append"])?;
    let [_, assistant, call] = fields(source, ["attempt", "assistant-text", "tool-call"])?;
    let [row] = fields(inbox, ["observation"])?;
    let [reference, _, turn, session, principal, attempt, _, _, _, _, actor, timestamp, content, status, _] =
        fields(
            row,
            [
                "ref",
                "seq",
                "turn",
                "session",
                "principal",
                "attempt",
                "caused-by",
                "tool",
                "kind",
                "topic",
                "actor",
                "timestamp",
                "content",
                "tool-status",
                "output-empty",
            ],
        )?;
    let [_, _, text] = fields(content, ["representation", "total-chars", "text"])?;
    let work = atom(source, "attempt")?;
    let id = atom(call, "id")?;
    let name = atom(call, "name")?;
    if delta.source_observation_id.is_some()
        || !work.starts_with("work_")
        || delta
            .covered_assistant_call_id
            .as_deref()?
            .strip_prefix("call_")?
            != work
        || delta.observation_id != format!("output_{work}_{id}")
        || !matches!(assistant, SExpr::List(p) if matches!(p.as_slice(), [_, SExpr::Atom(s)] if s.is_empty()))
        || !matches!(name, "read" | "search" | "edit" | "write" | "exec")
        || fields(call, ["id", "name", "arguments"]).is_none()
        || atom(row, "seq")? != delta.source_sequence.to_string()
    {
        return None;
    }
    let total = atom(content, "total-chars")?.parse::<usize>().ok()?;
    atom(content, "text")?;
    let row = delta_list(
        "observation",
        vec![
            reference.clone(),
            turn.clone(),
            session.clone(),
            principal.clone(),
            attempt.clone(),
            timestamp.clone(),
            actor.clone(),
            call.clone(),
            status.clone(),
            delta_list(
                "tool-output",
                vec![
                    delta_pair("original-chars", delta_atom(total)),
                    text.clone(),
                ],
            ),
        ],
    );
    Some(delta_list(
        "context-delta",
        vec![op.clone(), delta_pair("inbox-append", row)],
    ))
}

impl Sources {
    pub(super) fn project(&mut self, delta: &PromptCacheStructuredDelta, tree: &mut SExpr) -> bool {
        if delta.kind != PromptCacheDeltaKind::ToolOutput {
            return false;
        }
        let command = exec::Success::read(tree);
        if tree.get_path(&["source", "ref"]).is_none() {
            let Some(mut short) = inline_result(delta, tree) else {
                return false;
            };
            if let Some(receipt) = command {
                let _ = self.executions.project(&mut short, receipt, true);
            }
            *tree = short;
            return true;
        }
        if !self.observe(delta, tree) || reference_result(tree, delta.source_sequence).is_none() {
            return false;
        }
        if let Some(receipt) = command {
            let _ = self.executions.project(tree, receipt, false);
        } else {
            super::delta_read::project(tree, &mut self.read_explained);
        }
        if !self.explained {
            let SExpr::List(fields) = tree else {
                unreachable!()
            };
            fields.insert(1, delta_pair("tool-encoding", delta_atom(
                "result-of source.tool-call copies that block's id/name as caused-by/tool with kind tool_output, topic chat/tool_output, actor System-Executor. (accepted-by-source @eN kinds...) is a v1/on accepted annotation receipt: ordered kinds, source-seq N, activation=model-attempt=source.attempt, source-event=call_+source.attempt, intent.call-id=source.tool-call.id, no diagnostics, omissions or truncation."
            )));
            self.explained = true;
        }
        true
    }

    // Observe only typed, direct children during the existing append pass.
    // An assistant call with several outputs is intentionally ambiguous.
    fn observe(&mut self, delta: &PromptCacheStructuredDelta, tree: &SExpr) -> bool {
        let Some(source) = unique(tree, "source") else {
            return false;
        };
        let Some(reference) = atom(source, "ref") else {
            return false;
        };
        let call = || {
            let attempt = atom(source, "attempt")?;
            let event = delta.source_observation_id.as_ref()?;
            if Some(event) != delta.covered_assistant_call_id.as_ref()
                || !attempt.starts_with("work_")
                || event.strip_prefix("call_") != Some(attempt)
            {
                return None;
            }
            let tool = unique(source, "tool-call")?;
            let id = atom(tool, "id")?;
            Some(Call {
                event: event.clone(),
                id: id.to_owned(),
            })
        };
        self.by_ref
            .entry(reference.to_owned())
            .and_modify(|value| *value = None)
            .or_insert_with(call)
            .is_some()
    }

    // Rebuild the receipt from the abbreviated fields alone. The typed
    // encoder fixes field ordering and rejects changes to the wire contract.
    fn accepted(&self, row: &SExpr, scope: &ExecutionScope) -> Option<(SExpr, SExpr)> {
        let reference = atom(row, "ref")?;
        let seq = reference.strip_prefix("@e")?.parse::<u64>().ok()?;
        let call = self.by_ref.get(reference)?.as_ref()?;
        let receipt = named_form(row, "response-annotation-receipt")?;
        let SExpr::List(records) = named_form(receipt, "accepted")? else {
            return None;
        };
        let mut fields = vec![delta_atom(reference)];
        let mut accepted = Vec::new();
        for record in &records[1..] {
            let kind = atom(record, "kind")?;
            let (tag, call_id) = match kind {
                "intent" => (AnnotationKind::Intent, Some(call.id.clone())),
                "execution.progress" => (AnnotationKind::Progress, None),
                "execution.title" => (AnnotationKind::Title, None),
                _ => return None,
            };
            fields.push(delta_atom(kind));
            accepted.push(AcceptedFieldReceipt {
                kind: tag,
                call_id,
                observation_ref: None,
            });
        }
        if accepted.is_empty() {
            return None;
        }
        let attempt = call.event.strip_prefix("call_")?;
        let decoded = AnnotationReceipt {
            protocol: Protocol::On,
            source_event_id: Some(call.event.clone()),
            source_sequence: Some(seq),
            scope: Some(scope.clone()),
            activation_id: Some(attempt.to_owned()),
            model_attempt_id: Some(attempt.to_owned()),
            state: ReceiptState::Accepted,
            accepted,
            diagnostic_count: Some(0),
            omitted_diagnostics: Some(0),
            truncated: false,
        }
        .expression();
        Some((
            delta_list("accepted-by-source", fields),
            delta_list(
                "source",
                vec![delta_pair("ref", delta_atom(reference)), decoded],
            ),
        ))
    }

    pub(super) fn compact(&self, tail: &ModelTextPart) -> Option<ModelTextPart> {
        if self.by_ref.is_empty() {
            return None;
        }
        let mut tree = crate::sexpr::parse(tail.text.trim()).ok()?;
        if form_name(&tree)? != "current-response-annotations" {
            return None;
        }
        let SExpr::List(parts) = &tree else {
            return None;
        };
        let first = parts.get(1)?;
        let (header, rows) = match form_name(first)? {
            "fields-shared-by-each-receipt" => (first, &parts[2..]),
            "source" if parts.len() == 2 => (
                named_form(first, "response-annotation-receipt")?,
                &parts[1..],
            ),
            _ => return None,
        };
        let scope = ExecutionScope {
            execution_id: atom(header, "execution")?.to_owned(),
            generation: atom(header, "generation")?.parse().ok()?,
        };
        let mut seen = HashSet::new();
        let mut expanded = Vec::new();
        let mut short = vec![
            delta_pair("execution", delta_atom(&scope.execution_id)),
            delta_pair("generation", delta_atom(scope.generation)),
        ];
        for row in rows {
            if !seen.insert(atom(row, "ref")?) {
                return None;
            }
            if let Some((compact, decoded)) = self.accepted(row, &scope) {
                short.push(compact);
                expanded.push(decoded);
            }
        }
        // Compare against the complete canonical single or grouped tail.
        // In particular a different activation, diagnostic or future field
        // cannot disappear when changing the form of the shared header.
        if self.explained && expanded.len() == rows.len() && annotation_tail(expanded) == tree {
            tree = delta_list("current-response-annotations", short);
        } else {
            self.compact_mixed(&mut tree, &scope)?;
        }
        let text = format!("\n{tree}");
        (text.len() < tail.text.len()).then(|| ModelTextPart {
            text,
            ..tail.clone()
        })
    }

    // A mixed tail (e.g. a retry) keeps the original header, diagnostics
    // and exceptional rows. Only replace exact matches in the shared form.
    fn compact_mixed(&self, tree: &mut SExpr, scope: &ExecutionScope) -> Option<()> {
        let SExpr::List(parts) = tree else {
            return None;
        };
        let header = parts.get(1)?;
        if form_name(header)? != "fields-shared-by-each-receipt"
            || atom(header, "identity-encoding").is_none()
            || atom(header, "version")? != "1"
            || atom(header, "protocol")? != "on"
            || atom(header, "diagnostic-count")? != "0"
            || atom(header, "omitted-diagnostics")? != "0"
            || atom(header, "truncated")? != "false"
        {
            return None;
        }
        let mut shortened = 0;
        for row in &mut parts[2..] {
            if let Some((shorter, decoded)) = self.accepted(row, scope) {
                let receipt = named_form(&decoded, "response-annotation-receipt")?;
                let expected = delta_list(
                    "source",
                    vec![
                        named_form(&decoded, "ref")?.clone(),
                        delta_list(
                            "response-annotation-receipt",
                            vec![
                                named_form(receipt, "source-event")?.clone(),
                                named_form(receipt, "source-seq")?.clone(),
                                named_form(receipt, "state")?.clone(),
                                named_form(receipt, "accepted")?.clone(),
                            ],
                        ),
                    ],
                );
                if *row == expected {
                    *row = shorter;
                    shortened += 1;
                }
            }
        }
        if shortened < 2 {
            return None;
        }
        parts.insert(2,delta_pair("receipt-encoding",delta_atom(
            "(accepted-by-source @eN kinds...) is an accepted receipt for source @eN: source-seq N, source-event call_ + source.attempt. Kinds are in order. intent.call-id = source.tool-call.id."
        )));
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn delta(n: u64) -> PromptCacheStructuredDelta {
        PromptCacheStructuredDelta{
            observation_id:format!("result_{n}"),source_sequence:n+1,
            covered_assistant_call_id:Some(format!("call_work_{n}")),source_observation_id:Some(format!("call_work_{n}")),
            kind:PromptCacheDeltaKind::ToolOutput,
            text:format!("(context-delta (operation append-inbox-observation) (source (attempt work_{n}) (assistant-text \"\") (tool-call (id id_{n}) (name read)) (ref @e{n})) (inbox-append (observation (ref @e{}) (content fake))))",n+1)
        }
    }
    fn row(n: u64) -> SExpr {
        crate::sexpr::parse(&format!("(source (ref @e{n}) (response-annotation-receipt (version 1) (protocol on) (source-event call_work_{n}) (source-seq {n}) (model-attempt work_{n}) (activation work_{n}) (execution t) (generation 2) (state accepted) (accepted (record (kind execution.progress)) (record (kind execution.title)) (record (kind intent) (call-id id_{n}))) (diagnostic-count 0) (omitted-diagnostics 0) (truncated false)))")).unwrap()
    }
    fn tail(rows: Vec<SExpr>) -> ModelTextPart {
        ModelTextPart {
            text: format!("\n{}", annotation_tail(rows)),
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        }
    }
    fn successful(n: u64) -> PromptCacheStructuredDelta {
        let mut d = delta(n);
        d.text = d.text.replace("(content fake)", &format!(
            r#"(caused-by id_{n}) (tool read) (kind tool_output) (topic chat/tool_output) (actor System-Executor) (timestamp now) (content (representation full) (text "(tool read) (tool-status failure)")) (tool-status success) (output-empty false)"#));
        d
    }

    fn canonical(n: u64) -> SExpr {
        // Order in the actual v1 receipt from AnnotationReceipt::expression.
        crate::sexpr::parse(&row(n).to_string().replace(
            &format!("(source-seq {n}) (model-attempt work_{n}) (activation work_{n})"),
            &format!("(activation work_{n}) (model-attempt work_{n}) (source-seq {n})"),
        ))
        .unwrap()
    }

    #[test]
    fn delta_tool_projection_restores_the_same_block_and_canonical_receipts() {
        let seed = segmented_text_message(
            "user",
            SegmentedModelText {
                mind_prefix: false,
                parts: vec![ModelTextPart {
                    text: "(context (inbox))".into(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: false,
                }],
                prompt_cache_key: None,
            },
        )
        .unwrap();
        let blocks = [successful(1), successful(3)];
        let original = blocks.clone();
        let emit = |n, tail: Option<&ModelTextPart>, split: Option<&str>| {
            let wire = encode_delta_message(
                &seed,
                blocks[..n].iter(),
                tail,
                split.map(|s| (s, &blocks[..n], None)),
                None,
            )
            .unwrap();
            segmented_model_text(&wire).unwrap().parts
        };
        let one = tail(vec![canonical(1)]);
        let two = tail(vec![canonical(1), canonical(3)]);
        let first = emit(1, Some(&one), Some("scope"));
        let second = emit(2, Some(&two), Some("scope"));
        let no_tail = emit(2, None, Some("scope"));
        let full = emit(2, Some(&two), None);
        assert_eq!(original, blocks);
        assert_eq!(first[..2], second[..2]);
        assert_eq!(second[..3], no_tail);
        assert_eq!(full[3], two);
        assert_eq!(first[2].text.trim(), "(current-response-annotations (execution t) (generation 2) (accepted-by-source @e1 execution.progress execution.title intent))");
        assert_eq!(second[3].text.trim(), "(current-response-annotations (execution t) (generation 2) (accepted-by-source @e1 execution.progress execution.title intent) (accepted-by-source @e3 execution.progress execution.title intent))");
        for i in 1..=2 {
            let mut tree = crate::sexpr::parse(second[i].text.trim()).unwrap();
            let call = tree.get_path(&["source", "tool-call"]).unwrap();
            let id = atom(call, "id").unwrap();
            let name = atom(call, "name").unwrap();
            let restore = crate::sexpr::parse(&format!("(fields (caused-by {id}) (tool {name}) (kind tool_output) (topic chat/tool_output) (actor System-Executor))")).unwrap();
            let SExpr::List(fields) = tree.get_path_mut(&["inbox-append", "observation"]).unwrap()
            else {
                panic!()
            };
            let k = crate::sexpr::find_sub_idx_in_list(fields, "result-of").unwrap();
            assert_eq!(fields[k].to_string(), "(result-of source.tool-call)");
            let SExpr::List(original_fields) = restore else {
                panic!()
            };
            fields.splice(k..=k, original_fields.into_iter().skip(1));
            let SExpr::List(nodes) = &mut tree else {
                panic!()
            };
            let hint = crate::sexpr::find_sub_idx_in_list(nodes, "tool-encoding");
            assert_eq!(hint.is_some(), i == 1);
            if let Some(k) = hint {
                nodes.remove(k);
            }
            assert_eq!(tree, crate::sexpr::parse(full[i].text.trim()).unwrap());
        }
    }

    #[test]
    fn unannotated_output_pairs_only_with_its_own_call_and_never_with_user_prose() {
        let mut d = delta(1);
        d.source_observation_id = None;
        d.observation_id = "output_work_1_id_1".into();
        d.text=r#"(context-delta (operation append-inbox-observation)
            (source (attempt work_1) (assistant-text "") (tool-call (id id_1) (name exec) (arguments "{}")))
            (inbox-append (observation (ref @e2) (seq 2) (turn 1) (session s) (principal p) (attempt 1)
             (caused-by id_1) (tool exec) (kind tool_output) (topic chat/tool_output) (actor System-Executor)
             (timestamp now) (content (representation full) (total-chars 32) (text "(tool-status error)"))
             (tool-status success) (output-empty false))))"#.into();
        let original = crate::sexpr::parse(&d.text).unwrap();
        let mut tree = original.clone();
        let mut index = Sources::default();
        assert!(index.project(&d, &mut tree));
        let wire = tree.to_string();
        assert_eq!(wire.matches("id_1").count(), 1);
        assert!(
            wire.contains("(ref @e2)")
                && wire.contains("(timestamp now)")
                && wire.contains("(tool-status error)")
        );
        assert!(index.by_ref.is_empty());
        for (from, to) in [
            ("(assistant-text \"\")", "(assistant-text summary)"),
            ("(seq 2)", "(seq 99)"),
            ("(name exec)", "(name exec) (name edit)"),
            ("(principal p)", "(principal p) (more info)"),
            ("(tool exec)", "(tool edit)"),
            ("caused-by id_1", "caused-by id_2"),
            ("System-Executor", "Human"),
            ("representation full", "representation preview"),
            ("tool-status success", "tool-status rejected"),
            ("output-empty false", "output-empty true"),
        ] {
            let raw = crate::sexpr::parse(&d.text.replace(from, to)).unwrap();
            let mut tree = raw.clone();
            assert!(!index.project(&d, &mut tree), "{from}");
            assert_eq!(tree, raw);
        }
        d.observation_id.push('x');
        assert!(inline_result(&d, &original).is_none());
        d.observation_id.pop();
        d.covered_assistant_call_id = None;
        assert!(inline_result(&d, &original).is_none());
    }

    #[test]
    fn delta_tool_projection_requires_success_and_preserves_noncanonical_evidence() {
        let d = successful(1);
        let mut index = Sources::default();
        for (from, to) in [
            ("(ref @e1)", ""),
            ("attempt work_1", "attempt work_other"),
            ("caused-by id_1", "caused-by id_2"),
            ("tool read", "tool write"),
            ("name read", "name read) (name write"),
            ("actor System-Executor", "actor Human"),
            ("ref @e2", "ref @e7"),
            ("topic chat/tool_output", "topic custom"),
            ("representation full", "representation excerpt"),
            ("output-empty false", "output-empty true"),
            ("tool-status success", "tool-status error"),
            (
                "tool-status success",
                "tool-status success) (tool-status failed",
            ),
        ] {
            let mut changed = d.clone();
            changed.text = changed.text.replacen(from, to, 1);
            let mut tree = crate::sexpr::parse(&changed.text).unwrap();
            let original = tree.clone();
            assert!(!Sources::default().project(&changed, &mut tree), "{from}");
            assert_eq!(tree, original);
        }
        let mut tree = crate::sexpr::parse(&d.text).unwrap();
        assert!(index.project(&d, &mut tree));
        let receipt = tail(vec![canonical(1)]);
        assert!(index.compact(&receipt).is_some());
        for (from, to) in [
            ("activation work_1", "activation retry"),
            ("version 1", "version 2"),
            ("truncated false", "truncated true"),
            ("omitted-diagnostics 0", "omitted-diagnostics 2"),
            ("diagnostic-count 0", "diagnostic-count 3"),
            ("call-id id_1", "call-id id_9"),
            ("execution.title", "execution.result"),
            ("source-seq 1", "source-seq 2"),
            ("state accepted", "state unknown"),
            ("generation 2", "generation 2) (other metadata"),
        ] {
            let mut changed = receipt.clone();
            changed.text = changed.text.replacen(from, to, 1);
            assert!(index.compact(&changed).is_none(), "{from}");
        }
        index.observe(&d, &tree);
        assert!(index.compact(&receipt).is_none());
    }

    #[test]
    fn delta_receipts_wire_keeps_exact_order_and_preserves_retry_evidence() {
        let seed = segmented_text_message(
            "user",
            SegmentedModelText {
                mind_prefix: false,
                parts: vec![ModelTextPart {
                    text: "(context (inbox))".into(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: false,
                }],
                prompt_cache_key: None,
            },
        )
        .unwrap();
        let mut retry = row(3);
        retry
            .set_path(
                &["response-annotation-receipt", "activation"],
                delta_atom("retrying"),
            )
            .unwrap();
        let tail = tail(vec![row(1), retry, row(5)]);
        let deltas = [delta(1), delta(3), delta(5)];
        let original = deltas.clone();
        let emitted = |split: Option<&str>| {
            let wire = encode_delta_message(
                &seed,
                deltas.iter(),
                Some(&tail),
                split.map(|s| (s, &deltas[..], None)),
                None,
            )
            .unwrap();
            segmented_model_text(&wire).unwrap()
        };
        let full = emitted(None);
        let short = emitted(Some("scope"));
        assert_eq!(full.parts.last(), Some(&tail));
        assert_eq!(original, deltas);
        assert_eq!(full.parts[..4], short.parts[..4]);
        let last = short.parts.last().unwrap();
        assert!(!last.cache_boundary_after && last.text.len() < tail.text.len());
        let SExpr::List(mut body) = crate::sexpr::parse(last.text.trim()).unwrap() else {
            panic!()
        };
        assert_eq!(form_name(&body.remove(2)), Some("receipt-encoding"));
        assert_eq!(form_name(&body[3]), Some("source"));
        assert!(body[3].to_string().contains("(activation retrying)"));
        for (slot, n) in [(2, 1), (4, 5)] {
            assert_eq!(
                body[slot].to_string(),
                format!("(accepted-by-source @e{n} execution.progress execution.title intent)")
            );
            let call = crate::sexpr::parse(short.parts[slot - 1].text.trim()).unwrap();
            let id = atom(call.get_path(&["source", "tool-call"]).unwrap(), "id").unwrap();
            let attempt = atom(call.get_path(&["source"]).unwrap(), "attempt").unwrap();
            body[slot]=crate::sexpr::parse(&format!("(source (ref @e{n}) (response-annotation-receipt (source-event call_{attempt}) (source-seq {n}) (state accepted) (accepted (record (kind execution.progress)) (record (kind execution.title)) (record (kind intent) (call-id {id})))))")).unwrap();
        }
        assert_eq!(
            SExpr::List(body),
            crate::sexpr::parse(tail.text.trim()).unwrap()
        );
    }

    #[test]
    fn delta_receipts_fall_back_for_ambiguous_unrecognized_or_mismatched_rows() {
        let mut index = Sources::default();
        let add = |index: &mut Sources, d: PromptCacheStructuredDelta| {
            index.observe(&d, &crate::sexpr::parse(&d.text).unwrap())
        };
        let original = tail(vec![row(1), row(3)]);
        add(&mut index, delta(1));
        assert!(index.compact(&original).is_none());
        add(&mut index, delta(3));
        assert!(index.compact(&original).is_some());
        for (from, to) in [
            ("diagnostic-count 0", "diagnostic-count 1"),
            ("truncated false", "truncated true"),
            ("state accepted", "state rejected"),
            ("id_3", "wrong"),
            ("source-seq 3", "source-seq 9"),
            ("source-event call_work_3", "source-event call_work_5"),
            ("execution.title", "new-kind"),
            ("call-id id_1", "call-id id_1) (new-field silent"),
            ("ref @e3", "ref @e1"),
        ] {
            let mut changed = original.clone();
            changed.text = changed.text.replacen(from, to, 1);
            assert_ne!(original, changed);
            assert!(index.compact(&changed).is_none(), "{from}");
        }
        let mut other = row(3);
        other
            .set_path(
                &["response-annotation-receipt", "execution"],
                delta_atom("unrelated"),
            )
            .unwrap();
        assert!(index.compact(&tail(vec![row(1), other])).is_none());
        add(&mut index, delta(3));
        assert!(index.compact(&original).is_none());
    }
}
