//! A native edit/write may carry its own committed change. Both event IDs
//! remain addressable. Keep only offsets into the two immutable, fingerprinted
//! input items, never a copy of the file or its contents in the provider cache.
use super::{atom, child, SExpr, Substitution};
use std::ops::Range;

#[derive(Clone)]
pub(super) struct Attached {
    pub sequence: u64,
    insert_at: usize,
    encoding: Option<Range<usize>>,
    timestamp: Range<usize>,
    content: Range<usize>,
}

fn tags(node: &SExpr, head: &str, names: &[&str]) -> bool {
    let SExpr::List(items) = node else {
        return false;
    };
    matches!(items.first(), Some(SExpr::Atom(h)) if h == head)
        && items.len() == names.len() + 1
        && items[1..].iter().zip(names).all(|(item, name)| {
            matches!(item, SExpr::List(v) if matches!(v.first(), Some(SExpr::Atom(s)) if s == name))
        })
}

fn span(node: &SExpr, name: &str, mut pos: usize) -> Option<Range<usize>> {
    let value = child(node, name, &mut pos)?;
    Some(pos..pos + value.to_string().len())
}

impl Attached {
    // The caller already verified the same local execution job, event IDs,
    // native arguments and successful result. Reject any extra fields, media,
    // or appended step on the change. The result owns the shared turn/session.
    pub(super) fn bind(
        sequence: u64,
        change: &str,
        result: &SExpr,
        raw: &str,
    ) -> Option<Box<Self>> {
        let delta = crate::sexpr::parse(change.trim()).ok()?;
        let mut pos = change.len() - change.trim_start().len();
        let encoding = if tags(
            &delta,
            "context-delta",
            &["encoding", "operation", "inbox-append"],
        ) {
            if result.get_path(&["encoding"]).is_some() {
                return None;
            }
            Some(span(&delta, "encoding", pos)?)
        } else if tags(&delta, "context-delta", &["operation", "inbox-append"]) {
            None
        } else {
            return None;
        };
        let inbox = child(&delta, "inbox-append", &mut pos)?;
        let row = child(inbox, "observation", &mut pos)?;
        let content = row.get_path(&["content"])?;
        let mut insert_at = raw.len() - raw.trim_start().len();
        let parent = child(
            child(result, "inbox-append", &mut insert_at)?,
            "observation",
            &mut insert_at,
        )?;
        if atom(&delta, &["operation"])? != "append-inbox-observation"
            || !tags(inbox, "inbox-append", &["observation"])
            || !tags(
                row,
                "observation",
                &[
                    "ref",
                    "turn",
                    "session",
                    "kind",
                    "topic",
                    "actor",
                    "timestamp",
                    "content",
                ],
            )
            || !tags(
                content,
                "content",
                &["representation", "total-chars", "text"],
            )
            || atom(row, &["ref"])? != format!("@e{sequence}")
            || atom(row, &["kind"])? != "file_change"
            || atom(row, &["actor"])? != "System-CodingTools"
            || atom(row, &["topic"])? != "chat/file_change"
            || atom(content, &["representation"])? != "full"
            || atom(row, &["turn"])? != atom(parent, &["turn"])?
            || row.get_path(&["session"])? != parent.get_path(&["session"])?
            || atom(parent, &["tool-status"])? != "success"
            || parent.get_path(&["file-change"]).is_some()
            || change.trim() != delta.to_string()
            || !raw.trim_start().starts_with(&result.to_string())
        {
            return None;
        }
        // Do not retain a dangling same-as reference to the nested change.
        // A session dictionary entry must stay on the original observation.
        let timestamp = span(row, "timestamp", pos)?;
        let content = span(row, "content", pos)?;
        insert_at += parent.to_string().len() - 1;
        Some(Box::new(Self {
            sequence,
            insert_at,
            encoding,
            timestamp,
            content,
        }))
    }

    pub(super) fn join(&self, change: &str, output: &mut String, inline: &Substitution) {
        // Apply edits right to left so all offsets refer to the source.
        output.insert_str(
            self.insert_at,
            &format!(
                " (file-change (ref @e{}) {} {})",
                self.sequence,
                &change[self.timestamp.clone()],
                &change[self.content.clone()]
            ),
        );
        inline.apply(output);
        if let Some(range) = self.encoding.clone() {
            let start = output.len() - output.trim_start().len() + "(context-delta".len();
            output.insert_str(start, &format!(" {}", &change[range]));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sexpr::parse_all;

    const CHANGE: &str = r#"(context-delta (encoding 4 "Rule for Delta") (operation append-inbox-observation) (inbox-append (observation (ref @e8) (turn 1) (session s) (kind file_change) (topic chat/file_change) (actor System-CodingTools) (timestamp t1) (content (representation full) (total-chars 90) (text "内容 (ref @e1)")))))"#;
    const RESULT: &str = r#"
(context-delta (operation append-inbox-observation) (inbox-append (observation (ref @e9) (turn 1) (session s) (tool-call (id c) (name write) (arguments {})) (timestamp t2) (tool-status success) (tool-output (text done)))))
(tool-step @e9)"#;

    #[test]
    fn keeps_both_refs_first_rule_and_trailing_step_without_reading_quoted_text() {
        let forms = parse_all(RESULT).unwrap();
        let form = &forms[0];
        let inline = super::super::inline_call(
            form,
            RESULT,
            &serde_json::json!({"name":"write", "arguments":"{}", "call_id":"c"}),
            None,
        )
        .unwrap();
        let mut joined = RESULT.to_string();
        Attached::bind(8, CHANGE, form, RESULT)
            .unwrap()
            .join(CHANGE, &mut joined, &inline);
        let items = parse_all(&joined).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[1], forms[1]);
        assert!(joined.contains("(context-delta (encoding 4 \"Rule for Delta\")"));
        let row = items[0].get_path(&["inbox-append", "observation"]).unwrap();
        assert_eq!(atom(row, &["ref"]), Some("@e9"));
        assert_eq!(atom(row, &["caused-by"]), Some("c"));
        assert_eq!(atom(row, &["file-change", "ref"]), Some("@e8"));
        assert_eq!(
            atom(row, &["file-change", "content", "text"]),
            Some("内容 (ref @e1)")
        );
        for bad in [
            CHANGE.replace("turn 1", "turn 2"),
            CHANGE.replace("session s", "session another"),
            CHANGE.replace("System-CodingTools", "Human"),
            CHANGE.replace("@e8", "@e88"),
            CHANGE.replace("full", "preview"),
            CHANGE.replace("(turn 1)", "(turn 1) (new-field x)"),
            format!("{CHANGE}\n(other-step)"),
        ] {
            assert!(Attached::bind(8, &bad, form, RESULT).is_none());
        }
    }
}
