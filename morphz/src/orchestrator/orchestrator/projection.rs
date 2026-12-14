//! Wire-only, backwards references to exact immutable Observation fields.
//! A fresh dictionary for the seed and for the append stream keeps their
//! references self-contained. No fields in caller content are inspected.
use crate::sexpr::{parse, SExpr};
use std::collections::HashMap;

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

    pub(super) fn append(&mut self, text: &str) -> Option<String> {
        // Do not reparse tool output bodies that have no shared fields.
        if !text.contains("(inbox-append ") {
            return None;
        }
        let mut delta = parse(text).ok()?;
        self.compact(&mut delta, "inbox-append")
            .then(|| delta.to_string())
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
