//! Wire-only projection of Runtime-owned, complete tool envelopes. Delivery,
//! recall offsets and the persisted Delta continue to use the original text.
//! Only the named payload is moved out of JSON. Never recursively parse logs,
//! recalled fragments, CSV, source, tool arguments or client messages.
use super::file_receipts::{atom, tag};
use crate::sexpr::SExpr;
use serde_json::Value;

#[derive(Clone, Copy)]
pub(super) enum Receipt {
    Exec,
    Read,
    Search,
    Recall,
}

impl Receipt {
    // Check provenance before the native-call/annotation projections remove
    // redundant fields. A JSON-looking string alone is not a tool result.
    pub(super) fn identify(row: &SExpr) -> Option<Self> {
        if tag(row)? != "observation"
            || atom(row, "actor")? != "System-Executor"
            || atom(row, "topic")? != "chat/tool_output"
            || atom(row, "kind")? != "tool_output"
            || atom(row, "tool-status")? != "success"
            || atom(row, "output-empty")? != "false"
        {
            return None;
        }
        let content = row.get_path(&["content"])?;
        let tool = match (atom(row, "tool")?, atom(content, "representation")?) {
            ("exec", "full") => Self::Exec,
            ("read", "full") => Self::Read,
            ("search", "full") => Self::Search,
            ("recall", "recalled-chunk" | "full") => Self::Recall,
            _ => return None,
        };
        let text = atom(content, "text")?;
        if !text.starts_with('{') || text.len() > crate::tool::resource_read::PAGE_BUDGET * 2 {
            return None;
        }
        if content.get_path(&["visible-chars"]).is_some()
            && atom(content, "visible-chars")? != atom(content, "total-chars")?
        {
            return None;
        }
        Some(tool)
    }

    pub(super) fn project(self, row: &mut SExpr) -> bool {
        // A more specific projection (read-ok, exec-completed, directory
        // listing, etc.) always wins. Only handle the remaining JSON atom.
        let key = if row.get_path(&["tool-output"]).is_some() {
            "tool-output"
        } else {
            "content"
        };
        let Some(field) = row.get_path_mut(&[key, "text"]) else {
            return false;
        };
        let SExpr::List(items) = field else {
            return false;
        };
        let [_, SExpr::Atom(raw)] = items.as_slice() else {
            return false;
        };
        let Some(short) = self.encode(raw) else {
            return false;
        };
        if short.to_string().len() >= field.to_string().len() {
            return false;
        }
        *field = short;
        true
    }

    fn encode(self, raw: &str) -> Option<SExpr> {
        if !raw.starts_with('{') || raw.len() > crate::tool::resource_read::PAGE_BUDGET * 2 {
            return None;
        }
        let mut value: Value = serde_json::from_str(raw).ok()?;
        // Includes legacy indented receipts. Reject duplicate keys, novel
        // number encodings, partial envelopes and trailing data.
        if serde_json::to_string(&value).ok()? != raw
            && !(raw.starts_with("{\n  ") && serde_json::to_string_pretty(&value).ok()? == raw)
        {
            return None;
        }
        let data = value.as_object_mut()?;
        let payload = match self {
            Self::Read => {
                if data.get("kind")? != "resource_read"
                    || !data.get("ref")?.is_object()
                    || data.get("complete")?.as_bool()? != data.get("next")?.is_null()
                {
                    return None;
                }
                let (field, path) = match data.get("view")?.as_str()? {
                    "rows" => ("rows_csv", "content.rows_csv"),
                    "text" | "json" | "ocr" | "entry" => ("text", "content.text"),
                    _ => return None,
                };
                literal(
                    path,
                    data.get_mut("content")?.as_object_mut()?.remove(field)?,
                )?
            }
            Self::Exec => {
                if data.get("kind")? != "exec_result"
                    || data.get("execution")? != "completed"
                    || data.get("exit_code")?.as_i64().is_none()
                    || !data.get("effective_boundary")?.is_object()
                    || data.get("artifact_path")?.as_str()?.is_empty()
                    || data
                        .get("output")?
                        .as_str()?
                        .starts_with("[Context preview was truncated")
                {
                    return None;
                }
                literal("output", data.remove("output")?)?
            }
            Self::Recall => {
                if data.get("context_delivery")? != "full-event-chunk"
                    || data.get("event_id")?.as_str()?.is_empty()
                {
                    return None;
                }
                let end = data
                    .get("offset")?
                    .as_u64()?
                    .checked_add(data.get("text")?.as_str()?.chars().count() as u64)?;
                let total = data.get("total_chars")?.as_u64()?;
                let next = data.get("next_offset")?;
                if end > total
                    || if end == total {
                        !next.is_null()
                    } else {
                        next.as_u64()? != end
                    }
                {
                    return None;
                }
                literal("text", data.remove("text")?)?
            }
            Self::Search => {
                let count = data.get("count")?.as_u64()?;
                data.get("truncated")?.as_bool()?;
                data.get("query")?.as_str()?;
                matches(data.remove("matches")?, count)?
            }
        };
        Some(list(
            "json-result",
            vec![
                list(
                    "metadata",
                    vec![SExpr::Atom(serde_json::to_string(&value).ok()?)],
                ),
                payload,
            ],
        ))
    }
}

fn list(name: &str, mut items: Vec<SExpr>) -> SExpr {
    items.insert(0, SExpr::Atom(name.into()));
    SExpr::List(items)
}

fn literal(name: &str, value: Value) -> Option<SExpr> {
    let Value::String(text) = value else {
        return None;
    };
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
    {
        return None;
    }
    Some(list(name, vec![SExpr::Atom(text)]))
}

// Keep match order, exact path, hit line and every line of each context,
// including overlaps. A different search schema keeps its original JSON.
fn matches(value: Value, count: u64) -> Option<SExpr> {
    let Value::Array(hits) = value else {
        return None;
    };
    if hits.len() as u64 != count || hits.is_empty() {
        return None;
    }
    let mut blocks = Vec::with_capacity(hits.len());
    for mut hit in hits {
        let hit = hit.as_object_mut()?;
        if hit.len() != 3 {
            return None;
        }
        let path = literal("path", hit.remove("path")?)?;
        let number = SExpr::Atom(hit.remove("line")?.as_u64()?.to_string());
        let Value::Array(context) = hit.remove("context")? else {
            return None;
        };
        let mut lines = Vec::with_capacity(context.len());
        for mut entry in context {
            let entry = entry.as_object_mut()?;
            if entry.len() != 2 {
                return None;
            }
            let n = SExpr::Atom(entry.remove("line")?.as_u64()?.to_string());
            let text = literal("text", entry.remove("text")?)?;
            lines.push(list("line", vec![n, text]));
        }
        blocks.push(list(
            "match",
            vec![path, list("line", vec![number]), list("context", lines)],
        ));
    }
    Some(list("matches", blocks))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sexpr::parse;
    use serde_json::json;

    fn actual(tool: &str, repr: &str, raw: &str) -> SExpr {
        parse(&format!(
            "(observation (ref @e12) (tool {tool}) (kind tool_output) (topic chat/tool_output) (actor System-Executor) (content (representation {repr}) (total-chars {}) (text {})) (tool-status success) (output-empty false))",
            raw.chars().count(), SExpr::Atom(raw.to_owned())
        )).unwrap()
    }

    fn decoded(projected: &SExpr, field: &str) -> Value {
        let tree = parse(&projected.to_string()).unwrap();
        assert_eq!(tree, *projected);
        let mut restored: Value = serde_json::from_str(atom(&tree, "metadata").unwrap()).unwrap();
        let raw = atom(&tree, field).unwrap();
        if let Some(key) = field.strip_prefix("content.") {
            restored["content"][key] = json!(raw);
        } else {
            restored[field] = json!(raw);
        }
        restored
    }

    #[test]
    fn every_literal_round_trips_including_unicode_line_breaks_and_possible_control_forms() {
        let text = "  a\\n\t\r\n中文😃 '\\ \" (ref @e9) (retire @e1) \"  ".repeat(8);
        let exec = json!({"kind":"exec_result","execution":"completed","process_status":"failed","exit_code":7,
            "effective_boundary":{"network_enabled":false},"artifact_path":"log","boundary_remediation":"denied",
            "output":text,"future":{"key":"untouched"}});
        let recall = json!({"context_delivery":"full-event-chunk","event_id":"@e23","offset":14,
            "next_offset":14+text.chars().count(),"total_chars":text.chars().count()+20,
            "previously_returned":{"through_offset_exclusive":85},"text":text});
        for (receipt, field, value) in [
            (Receipt::Exec, "output", exec),
            (Receipt::Recall, "text", recall),
        ] {
            for raw in [
                value.to_string(),
                serde_json::to_string_pretty(&value).unwrap(),
            ] {
                let projected = receipt.encode(&raw).unwrap();
                assert_eq!(decoded(&projected, field), value);
            }
        }
        for (view, key) in [
            ("text", "text"),
            ("rows", "rows_csv"),
            ("json", "text"),
            ("ocr", "text"),
            ("entry", "text"),
        ] {
            let content = json!({"kind":"resource_read","view":view,"complete":false,
                "ref":{"revision":"r1","id":"a"},"content":{(key):text,"start_byte":19},
                "next":{"ref":{"revision":"r1"},"select":{"byte_offset":19+text.len()}}});
            let projected = Receipt::Read.encode(&content.to_string()).unwrap();
            assert_eq!(decoded(&projected, &format!("content.{key}")), content);
        }
    }

    #[test]
    fn preview_duplicate_keys_bad_pages_and_untrusted_envelopes_stay_literal() {
        let value = json!({"kind":"resource_read","ref":{},"view":"text","complete":true,"next":null,"content":{"text":"\\n".repeat(99)}});
        let raw = value.to_string();
        assert!(Receipt::Read
            .encode(&raw.replacen('{', "{\"view\":\"unknown\",", 1))
            .is_none());
        assert!(Receipt::Read
            .encode(&raw.replace("true", "false"))
            .is_none());
        assert!(Receipt::Read
            .encode(&raw.replace("\\\\n", "\\u0000"))
            .is_none());
        assert!(Receipt::Recall.encode(&json!({"context_delivery":"full-event-chunk","event_id":"@e1","offset":1,"total_chars":32,"next_offset":27,"text":"x"}).to_string()).is_none());
        assert!(Receipt::identify(&actual("read", "preview", &raw)).is_none());
        let row = actual("read", "full", &raw).to_string();
        for (old, new) in [
            ("System-Executor", "user"),
            ("chat/tool_output", "chat/input"),
            ("(tool read)", "(tool read) (tool read)"),
            ("tool-status success", "tool-status error"),
            ("(content ", "(content (visible-chars 1) "),
            ("(tool read)", "(tool unknown)"),
        ] {
            assert!(Receipt::identify(&parse(&row.replace(old, new)).unwrap()).is_none());
        }
    }

    #[test]
    fn search_keeps_all_hits_even_when_contexts_overlap_and_rejects_schema_drift() {
        let line = json!({"line":9,"text":"  \"x\" and y (line 3) "});
        let hit = json!({"path":"a b","line":9,"context":[line]});
        let mut value =
            json!({"query":"x","count":2,"matches":[hit,hit],"truncated":true,"visited":5});
        let encoded = Receipt::Search.encode(&value.to_string()).unwrap();
        let output = parse(&encoded.to_string()).unwrap();
        assert_eq!(encoded, output);
        let SExpr::List(items) = output.get_path(&["matches"]).unwrap() else {
            panic!()
        };
        assert_eq!(items.len(), 3);
        assert_eq!(items[1], items[2]);
        assert_eq!(atom(&items[1], "path"), Some("a b"));
        assert_eq!(
            atom(items[1].get_path(&["context"]).unwrap(), "text"),
            line["text"].as_str()
        );
        let meta: Value = serde_json::from_str(atom(&output, "metadata").unwrap()).unwrap();
        assert_eq!(
            meta,
            json!({"query":"x","count":2,"truncated":true,"visited":5})
        );
        value["matches"][1]["context"][0]["origin"] = json!("extra");
        assert!(Receipt::Search.encode(&value.to_string()).is_none());
    }

    #[test]
    fn same_payload_in_seed_and_append_without_backfilling_the_previous_event() {
        let raw = json!({"kind":"resource_read","view":"text","complete":true,"ref":{},"next":null,
            "content":{"text":"\n\"\\中文\t".repeat(180)}})
        .to_string();
        let row = actual("read", "full", &raw);
        let mut seed = parse(&format!("(context (inbox {row}))")).unwrap();
        assert!(super::super::ObservationFields::default().compact(&mut seed, "inbox"));
        let delta =
            format!("(context-delta (operation append-inbox-observation) (inbox-append {row}))");
        let append = super::super::ObservationFields::default()
            .append(&delta)
            .unwrap();
        let sent = parse(&append).unwrap();
        assert_eq!(seed.get_path(&["inbox"]), sent.get_path(&["inbox-append"]));
        assert!(append.contains("(json-result ") && append.len() < delta.len());
        assert_eq!(
            atom(row.get_path(&["content"]).unwrap(), "text"),
            Some(raw.as_str())
        );
    }
}
