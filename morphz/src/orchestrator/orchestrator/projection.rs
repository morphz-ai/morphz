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
            for field in fields.iter_mut().skip(1) {
                let SExpr::List(parts) = field else { continue };
                let Some(SExpr::Atom(name)) = parts.first() else {
                    continue;
                };
                if !matches!(name.as_str(), "format-binding" | "delivery") {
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
        if !text.contains("(format-binding ") && !text.contains("(delivery ") {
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
