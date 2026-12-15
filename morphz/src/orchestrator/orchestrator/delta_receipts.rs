//! The final, short-lived annotation tail may back-reference an unambiguous
//! tool call already present in this exact request. Never mutate the Seed,
//! durable lineage, accepted records or diagnostics.
use super::*;

#[derive(Default)]
pub(super) struct Sources {
    by_ref: HashMap<String, Option<Call>>,
}

struct Call {
    event: String,
    id: String,
}

fn atom<'a>(row: &'a SExpr, key: &str) -> Option<&'a str> {
    match row.get_path(&[key])? {
        SExpr::Atom(s) if !s.is_empty() => Some(s),
        _ => None,
    }
}

impl Sources {
    // Observe only typed, direct children during the existing append pass.
    // An assistant call with several outputs is intentionally ambiguous.
    pub(super) fn observe(&mut self, delta: &PromptCacheStructuredDelta, tree: &SExpr) {
        if delta.kind != PromptCacheDeltaKind::ToolOutput {
            return;
        }
        let Some(source) = named_form(tree, "source") else {
            return;
        };
        let Some(reference) = atom(source, "ref") else {
            return;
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
            let id = atom(named_form(source, "tool-call")?, "id")?;
            Some(Call {
                event: event.clone(),
                id: id.to_owned(),
            })
        };
        self.by_ref
            .entry(reference.to_owned())
            .and_modify(|value| *value = None)
            .or_insert_with(call);
    }

    fn shorthand(&self, row: &SExpr) -> Option<SExpr> {
        let reference = atom(row, "ref")?;
        let seq = reference.strip_prefix("@e")?.parse::<u64>().ok()?;
        let call = self.by_ref.get(reference)?.as_ref()?;
        let receipt = named_form(row, "response-annotation-receipt")?;
        let SExpr::List(records) = named_form(receipt, "accepted")? else {
            return None;
        };
        let mut fields = vec![delta_atom(reference)];
        let mut expected = Vec::new();
        for record in &records[1..] {
            let kind = atom(record, "kind")?;
            let mut attrs = vec![delta_pair("kind", delta_atom(kind))];
            match kind {
                "intent" => attrs.push(delta_pair("call-id", delta_atom(&call.id))),
                "execution.progress" | "execution.title" => {}
                _ => return None,
            }
            fields.push(delta_atom(kind));
            expected.push(delta_list("record", attrs));
        }
        // Require exact round-trip equality, including order. An explicit
        // activation (retry), mismatch, or any new field keeps the full row.
        let decoded = delta_list(
            "source",
            vec![
                delta_pair("ref", delta_atom(reference)),
                delta_list(
                    "response-annotation-receipt",
                    vec![
                        delta_pair("source-event", delta_atom(&call.event)),
                        delta_pair("source-seq", delta_atom(seq)),
                        delta_pair("state", delta_atom("accepted")),
                        delta_list("accepted", expected),
                    ],
                ),
            ],
        );
        (fields.len() > 1 && &decoded == row).then(|| delta_list("accepted-by-source", fields))
    }

    pub(super) fn compact(&self, tail: &ModelTextPart) -> Option<ModelTextPart> {
        if self.by_ref.len() < 2 {
            return None;
        }
        let mut tree = crate::sexpr::parse(tail.text.trim()).ok()?;
        if form_name(&tree)? != "current-response-annotations" {
            return None;
        }
        let SExpr::List(parts) = &mut tree else {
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
        let mut seen = HashSet::new();
        for row in &parts[2..] {
            if !seen.insert(atom(row, "ref")?) {
                return None;
            }
        }
        let mut shortened = 0;
        for row in &mut parts[2..] {
            if let Some(shorter) = self.shorthand(row) {
                *row = shorter;
                shortened += 1;
            }
        }
        if shortened < 2 {
            return None;
        }
        parts.insert(2,delta_pair("receipt-encoding",delta_atom(
            "(accepted-by-source @eN kinds...) is an accepted receipt for source @eN: source-seq N, source-event call_ + source.attempt. Kinds are in order. intent.call-id = source.tool-call.id."
        )));
        let text = format!("\n{tree}");
        (text.len() < tail.text.len()).then(|| ModelTextPart {
            text,
            ..tail.clone()
        })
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
    #[test]
    fn delta_receipts_wire_keeps_exact_order_and_preserves_retry_evidence() {
        let seed = segmented_text_message(
            "user",
            SegmentedModelText {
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
        let emitted = |split| {
            let wire = encode_delta_message(&seed, deltas.iter(), Some(&tail), split).unwrap();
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
