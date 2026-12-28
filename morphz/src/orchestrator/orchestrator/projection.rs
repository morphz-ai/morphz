//! Wire-only, backwards references to exact immutable Observation fields.
//! A fresh dictionary for the seed and for the append stream keeps their
//! references self-contained. File receipts use only Runtime-owned envelopes.
use crate::sexpr::{parse, SExpr};
use std::collections::HashMap;

#[path = "file_receipts.rs"]
mod file_receipts;
#[path = "receipt_json.rs"]
mod receipt_json;

#[derive(Default)]
pub(super) struct ObservationFields {
    first: HashMap<String, String>,
}

impl ObservationFields {
    pub(super) fn compact(&mut self, tree: &mut SExpr, key: &str) -> bool {
        let Some(SExpr::List(rows)) = tree.get_path_mut(&[key]) else {
            return false;
        };
        let mut changed = false;
        for row in rows.iter_mut().skip(1) {
            if key == "inbox" {
                changed |= file_receipts::project(row, None);
                if let Some(receipt) = receipt_json::Receipt::identify(row) {
                    changed |= receipt.project(row);
                }
            }
            let Some(SExpr::Atom(reference)) = row.get_path(&["ref"]) else {
                continue;
            };
            let Some(seq) = reference.strip_prefix("@e") else {
                continue;
            };
            if seq.is_empty() || !seq.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let reference = reference.clone();
            let SExpr::List(fields) = row else { continue };
            if !matches!(fields.first(), Some(SExpr::Atom(name)) if name=="observation") {
                continue;
            }
            // @eN already carries this exact append sequence. Control
            // signals and any noncanonical references are left alone.
            let size = fields.len();
            fields.retain(|f| {
                !matches!(f,SExpr::List(parts) if matches!(parts.as_slice(),
                [SExpr::Atom(tag),SExpr::Atom(seq)] if tag=="seq" && seq == &reference[2..]))
            });
            changed |= fields.len() != size;
            for field in fields.iter_mut().skip(1) {
                let SExpr::List(parts) = field else { continue };
                let Some(SExpr::Atom(name)) = parts.first() else {
                    continue;
                };
                if !matches!(
                    name.as_str(),
                    "format-binding" | "delivery" | "session" | "principal"
                ) {
                    continue;
                }
                let name = name.clone();
                let plain = field.to_string();
                if plain.len() <= name.len() + reference.len() + 16 {
                    continue;
                }
                let first = self.first.entry(plain).or_insert_with(|| reference.clone());
                if *first == reference {
                    continue;
                }
                *field = SExpr::List(vec![
                    SExpr::Atom(name),
                    SExpr::List(vec![
                        SExpr::Atom("same-as".into()),
                        SExpr::Atom(first.clone()),
                    ]),
                ]);
                changed = true;
            }
        }
        changed
    }

    pub(super) fn append_with(
        &mut self,
        text: &str,
        project: impl FnOnce(&mut SExpr) -> bool,
    ) -> Option<String> {
        // Do not reparse tool output bodies that have no shared fields.
        if !text.contains("(inbox-append ") {
            return None;
        }
        let mut delta = parse(text).ok()?;
        // The original source and result are still paired here, even with
        // annotations disabled. Receipt aliases may remove those fields.
        let files = file_receipts::append(&mut delta);
        let path = &["inbox-append", "observation"];
        let receipt = delta
            .get_path(path)
            .and_then(receipt_json::Receipt::identify);
        let mut projected = project(&mut delta);
        if let (Some(receipt), Some(row)) = (receipt, delta.get_path_mut(path)) {
            projected |= receipt.project(row);
        }
        (self.compact(&mut delta, "inbox-append") || projected || files).then(|| delta.to_string())
    }

    #[cfg(test)]
    fn append(&mut self, text: &str) -> Option<String> {
        self.append_with(text, |_| false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_identity_always_points_to_a_literal_even_across_another_user() {
        let mut fields = ObservationFields::default();
        let message = |seq, owner: &str| {
            format!("(context-delta (inbox-append (observation (ref @e{seq}) (seq {seq}) (session fixed-long-session-id-on-this-machine) (principal {owner}) (timestamp 10:10) (caused-by @e9) (turn 3))))")
        };
        let alice = "alice-in-the-current-organization";
        let bob = "bob-in-a-different-organization";
        let first = fields.append(&message(10, alice)).unwrap();
        assert!(first.contains(alice) && !first.contains("(seq "));
        let second = fields.append(&message(11, bob)).unwrap();
        assert!(second.contains(bob) && second.contains("(session (same-as @e10))"));
        let third = fields
            .append(&message(12, alice).replace("(seq 12)", "(seq 100)"))
            .unwrap();
        assert!(third.contains("(principal (same-as @e10))") && third.contains("(seq 100)"));
        assert!(third.contains("(timestamp 10:10) (caused-by @e9) (turn 3)"));
    }
    #[test]
    fn binding_aliases_preserve_format_variants_and_do_not_rewrite_content() {
        let row = |id, hash: &str| {
            format!("(observation (ref @e{id}) (format input 1) (format-binding {hash}) (delivery (accept xxxxxxxx yyyyyyyyy zzzzzzzzz) (required)) (content (format-binding {hash})))")
        };
        let a = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let b = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdee";
        let mut view = parse(&format!(
            "(context (inbox {} {} {}))",
            row(1, a),
            row(2, b),
            row(3, a)
        ))
        .unwrap();
        let mut shared = ObservationFields::default();
        assert!(shared.compact(&mut view, "inbox"));
        let text = view.to_string();
        assert_eq!(text.matches("(delivery (same-as @e1))").count(), 2);
        assert_eq!(text.matches("(format-binding (same-as @e1))").count(), 1);
        assert_eq!(text.matches(a).count(), 3);
        assert_eq!(text.matches(b).count(), 2);
        let mut delta = ObservationFields::default();
        assert!(delta
            .append(&format!("(context-delta (inbox-append {}))", row(4, a)))
            .is_none());
        let next = delta
            .append(&format!("(context-delta (inbox-append {}))", row(5, a)))
            .unwrap();
        assert!(next.contains("(format-binding (same-as @e4))"));
    }
}

/// Exact relation syntax in an authorized Mind. Compact rows still carry
/// both endpoints, direction, kind and creation version. Never interpret
/// user data, frame bodies or transaction arguments as projected edges.
pub(super) struct Relation<'a> {
    pub subject: &'a str,
    pub kind: &'a str,
    pub object: &'a str,
    pub version: u64,
}

impl<'a> Relation<'a> {
    pub fn read(row: &'a SExpr) -> Option<Self> {
        let SExpr::List(items) = row else { return None };
        let [SExpr::Atom(tag), s, k, o, v] = items.as_slice() else {
            return None;
        };
        if tag != "relation" {
            return None;
        }
        fn named<'b>(field: &'b SExpr, name: &str) -> Option<&'b str> {
            let SExpr::List(parts) = field else {
                return None;
            };
            let [SExpr::Atom(k), SExpr::Atom(value)] = parts.as_slice() else {
                return None;
            };
            (k == name).then_some(value.as_str())
        }
        let (subject, kind, object, ver) = match (s, k, o, v) {
            (SExpr::Atom(s), SExpr::Atom(k), SExpr::Atom(o), SExpr::Atom(v)) => {
                (s.as_str(), k.as_str(), o.as_str(), v.as_str())
            }
            _ => (
                named(s, "subject")?,
                named(k, "type")?,
                named(o, "object")?,
                named(v, "created-version")?,
            ),
        };
        let version = ver.parse::<u64>().ok()?;
        (version.to_string() == ver).then_some(Self {
            subject,
            kind,
            object,
            version,
        })
    }

    fn compact(row: &mut SExpr) {
        let Some(edge) = Relation::read(row) else {
            return;
        };
        *row = SExpr::List(vec![
            SExpr::Atom("relation".into()),
            SExpr::Atom(edge.subject.into()),
            SExpr::Atom(edge.kind.into()),
            SExpr::Atom(edge.object.into()),
            SExpr::Atom(edge.version.to_string()),
        ]);
    }
}

/// Compact first revisions and drop the renderer-derived count. Keep semantic fields,
/// protected/retiring state, direct source edges and supersession facts.
pub(super) fn compact_frame_metadata(view: &mut SExpr) {
    let Some(SExpr::List(rows)) = view.get_path_mut(&["mind"]) else {
        return;
    };
    for item in rows.iter_mut().skip(1) {
        let SExpr::List(frame) = item else { continue };
        if matches!(frame.first(),Some(SExpr::Atom(tag)) if tag=="relations") {
            frame.iter_mut().skip(1).for_each(Relation::compact);
            continue;
        }
        if !matches!(frame.first(),Some(SExpr::Atom(tag)) if tag=="frame") {
            continue;
        }
        // Lossless shorthand for the common unedited version triple. Only
        // handle renderer-owned fields, never rewrite frame bodies or IDs.
        if let Some([SExpr::List(rev), SExpr::List(created), SExpr::List(updated)]) =
            frame.get(2..5)
        {
            if matches!(rev.as_slice(), [SExpr::Atom(k), SExpr::Atom(v)] if k == "revision" && v == "1")
                && matches!(created.as_slice(), [SExpr::Atom(k), SExpr::Atom(v)] if k=="created-version" && v.parse::<u64>().is_ok())
                && matches!(updated.as_slice(), [SExpr::Atom(k), v] if k=="updated-version" && v == &created[1])
            {
                let version = created[1].clone();
                frame.splice(2..5, [SExpr::List(vec![SExpr::Atom("v1".into()), version])]);
            }
        }
        frame.retain(|field| {
            let SExpr::List(parts)=field else {return true};
            !matches!(parts.as_slice(),[SExpr::Atom(name),SExpr::List(count)] if name=="usage" &&
                matches!(count.as_slice(),[SExpr::Atom(field), SExpr::Atom(value)] if field=="referenced-by-active-frames" && value.parse::<usize>().is_ok()))
        });
    }
}

#[test]
fn direct_relations_round_trip_in_order_without_rewriting_nested_facts() {
    let full = r#"(relation (subject "a b") (type supports) (object c) (created-version 24))"#;
    let reversed = "(relation c supports a 25)";
    let mut view = parse(&format!(
        "(context (mind (frame (body (relations {full}))) (relations {full} {reversed})))"
    ))
    .unwrap();
    compact_frame_metadata(&mut view);
    compact_frame_metadata(&mut view);
    let summary = r#"(relation "a b" supports c 24)"#;
    assert_eq!(
        view.to_string(),
        format!(
            "(context (mind (frame (body (relations {full}))) (relations {summary} {reversed})))"
        )
    );
    for text in [full, summary] {
        let row = parse(text).unwrap();
        let edge = Relation::read(&row).unwrap();
        assert_eq!(
            (edge.subject, edge.kind, edge.object, edge.version),
            ("a b", "supports", "c", 24)
        );
    }
    for text in [
        "(relation a supports c 1 2)",
        "(relation a supports c 02)",
        "(relation a (type supports) c 2)",
        "(relation (subject a) (type y) (object b) (created-version 4) (hidden extra))",
    ] {
        let mut row = parse(text).unwrap();
        assert!(Relation::read(&row).is_none());
        Relation::compact(&mut row);
        assert_eq!(row.to_string(), text);
    }
}

#[test]
fn strip_only_derived_metadata_not_embedded_data() {
    let mut view=parse("(context (mind (frame (id x) (usage (referenced-by-active-frames 2)) (body (usage (referenced-by-active-frames 2)))) (frame (id y) (sources x) (protected true))) (observation-state (state (ref @e1) (usage (reference-count-total 3)))))").unwrap();
    compact_frame_metadata(&mut view);
    let text = view.to_string();
    assert_eq!(text.matches("referenced-by-active-frames").count(), 1);
    assert!(text.contains("(body (usage (referenced-by-active-frames 2)))"));
    assert!(text.contains("(sources x) (protected true)"));
    assert!(text.contains("(reference-count-total 3)"));
}

/// Admission, calibration and accounting still use the unprojected ContextView.
/// Normal and notice require the same action. Keep alert details and fail
/// visible on a new or malformed level. Only inspect the direct kernel field.
pub(super) fn omit_diagnostics(view: &mut SExpr) {
    if let Some(SExpr::List(kernel)) = view.get_path_mut(&["kernel"]) {
        if let Some(i) = crate::sexpr::find_sub_idx_in_list(kernel, "context-pressure") {
            // The configured window is useful even in a quiet session.
            // It must not disappear or be mistaken for current usage.
            let capacity = kernel[i].get_path(&["hard-limit"]).cloned();
            if matches!(kernel[i].get_path(&["level"]), Some(SExpr::Atom(l)) if matches!(l.as_str(), "normal" | "notice"))
            {
                kernel.remove(i);
            }
            if let Some(limit) = capacity {
                kernel.push(SExpr::List(vec![
                    SExpr::Atom("context-window".into()),
                    SExpr::List(vec![SExpr::Atom("hard-limit".into()), limit]),
                ]));
            }
        }
    }
    for (group, hidden) in [
        (
            "context-pressure",
            &["token-model", "token-source", "token-scope"][..],
        ),
        ("cognitive-clock", &["last-advanced-by"][..]),
    ] {
        if let Some(SExpr::List(fields)) = view.get_path_mut(&["kernel", group]) {
            fields.retain(|field| !matches!(field, SExpr::List(v) if matches!(v.first(), Some(SExpr::Atom(k)) if hidden.contains(&k.as_str()))));
        }
    }
}

#[test]
fn pressure_is_silent_until_actionable_and_does_not_edit_observations() {
    for (level, visible) in [
        ("normal", false),
        ("notice", false),
        ("warning", true),
        ("critical", true),
        ("unrecognized", true),
    ] {
        let mut view = parse(&format!("(context (kernel (context-pressure (level {level}) (hard-limit 262144) (estimated-tokens 700)) (wake (cause tool-output))) (mind (frame (body (context-pressure (level normal))))) (evaluation-environment (local-time (current today))))")).unwrap();
        let original = view.clone();
        omit_diagnostics(&mut view);
        assert_eq!(
            view.get_path(&["kernel", "context-pressure"]).is_some(),
            visible
        );
        assert_eq!(
            view.get_path(&["kernel", "context-window", "hard-limit"]),
            original.get_path(&["kernel", "context-pressure", "hard-limit"])
        );
        assert_eq!(
            view.get_path(&["kernel", "context-pressure", "estimated-tokens"])
                .is_some(),
            visible
        );
        for key in ["mind", "evaluation-environment"] {
            assert_eq!(view.get_path(&[key]), original.get_path(&[key]));
        }
        assert!(view.get_path(&["kernel", "wake"]).is_some());
    }
}

#[test]
fn dates_and_pressure_actions_survive_reduction() {
    let mut view=parse("(context (kernel (context-pressure (token-model m) (token-source s) (token-scope detailed) (token-accuracy exact) (level warning) (hard-limit 24000)) (cognitive-clock (tick 41) (last-advanced-by b)) (wake (due 10:00))) (evaluation-environment (local-time (current today) (time-zone local))))").unwrap();
    omit_diagnostics(&mut view);
    assert_eq!(view.to_string(),"(context (kernel (context-pressure (token-accuracy exact) (level warning) (hard-limit 24000)) (cognitive-clock (tick 41)) (wake (due 10:00)) (context-window (hard-limit 24000))) (evaluation-environment (local-time (current today) (time-zone local))))");
}

#[test]
fn first_revision_short_form_preserves_nested_data_protection_and_edits() {
    let original = "(context (mind (frame (id a) (revision 1) (created-version 7) (updated-version 7) (protected true) (body (revision 1) (created-version 7) (updated-version 7))) (frame (id b) (revision 2) (created-version 7) (updated-version 8)) (frame (id c) (revision 1) (created-version 7) (updated-version 9))))";
    let mut view = parse(original).unwrap();
    compact_frame_metadata(&mut view);
    compact_frame_metadata(&mut view);
    assert_eq!(
        view.to_string(),
        original.replacen(
            "(revision 1) (created-version 7) (updated-version 7)",
            "(v1 7)",
            1
        )
    );
}
