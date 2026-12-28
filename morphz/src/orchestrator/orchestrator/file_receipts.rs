//! Compact only the model's view of verified file receipts. Never rewrite a
//! previous block, parse user prose, or look up an event outside this view.
use crate::session_io::{native::parse_tool_arguments, Data};
use crate::sexpr::SExpr;
use serde_json::{json, Value};

pub(super) fn tag(node: &SExpr) -> Option<&str> {
    let SExpr::List(parts) = node else {
        return None;
    };
    let SExpr::Atom(name) = parts.first()? else {
        return None;
    };
    Some(name)
}

fn field<'a>(node: &'a SExpr, key: &str) -> Option<&'a SExpr> {
    let SExpr::List(items) = node else {
        return None;
    };
    let mut found = items.iter().filter(|item| tag(item) == Some(key));
    let SExpr::List(pair) = found.next()? else {
        return None;
    };
    let [_, value] = pair.as_slice() else {
        return None;
    };
    found.next().is_none().then_some(value)
}

pub(super) fn atom<'a>(node: &'a SExpr, key: &str) -> Option<&'a str> {
    let SExpr::Atom(value) = field(node, key)? else {
        return None;
    };
    Some(value)
}

fn full_text(row: &SExpr) -> Option<&str> {
    let content = row.get_path(&["content"])?;
    let text = atom(content, "text")?;
    (atom(content, "representation")? == "full"
        && atom(content, "total-chars")?.parse::<usize>().ok()? == text.chars().count()
        && content.get_path(&["visible-chars"]).is_none())
    .then_some(text)
}

pub(super) fn append(tree: &mut SExpr) -> bool {
    if tag(tree) != Some("context-delta")
        || atom(tree, "operation") != Some("append-inbox-observation")
    {
        return false;
    }
    let SExpr::List(parts) = tree else {
        return false;
    };
    let (source, inbox) = match parts.as_mut_slice() {
        [_, _, source, inbox] if tag(source) == Some("source") => {
            (source.get_path_mut(&["tool-call"]), inbox)
        }
        [_, _, inbox] => (None, inbox),
        _ => return false,
    };
    if tag(inbox) != Some("inbox-append") {
        return false;
    }
    let SExpr::List(parts) = inbox else {
        return false;
    };
    let [_, row] = parts.as_mut_slice() else {
        return false;
    };
    project(row, source)
}

pub(super) fn project(row: &mut SExpr, call: Option<&mut SExpr>) -> bool {
    if tag(row) != Some("observation")
        || atom(row, "tool") != Some("read")
        || atom(row, "kind") != Some("tool_output")
        || atom(row, "topic") != Some("chat/tool_output")
        || atom(row, "actor") != Some("System-Executor")
        || atom(row, "tool-status") != Some("success")
        || atom(row, "output-empty") != Some("false")
    {
        return false;
    }
    let Some(raw) = full_text(row) else {
        return false;
    };
    let short = if raw.starts_with('{') {
        directory(raw)
    } else {
        call.and_then(|source| line_range(raw, row, source))
    };
    let Some(short) = short else { return false };
    let Some(SExpr::List(pair)) = row.get_path_mut(&["content", "text"]) else {
        return false;
    };
    pair[1] = SExpr::Atom(short);
    true
}

// Each child name and reference is derivable from its path only when the
// source and the exact join agree. Keep the page order, revision and scope.
fn directory(raw: &str) -> Option<String> {
    if raw.len() > crate::tool::resource_read::PAGE_BUDGET * 2
        || !raw.contains("\"view\":\"entries\"")
    {
        return None;
    }
    let mut page: Value = serde_json::from_str(raw).ok()?;
    if page.get("kind")? != "resource_read"
        || page.get("view")? != "entries"
        || page.get("complete")? != true
        || !page.get("next")?.is_null()
        || serde_json::to_string(&page).ok()? != raw
    {
        return None;
    }
    let source = page.get("ref")?.get("source")?.as_str()?;
    let root = page.get("ref")?.get("id")?.as_str()?;
    let content = page.get("content")?;
    let entries = content.get("entries")?.as_array()?;
    if !source.starts_with("workspace:")
        || content.get("root")? != root
        || content.get("count")?.as_u64()? != entries.len() as u64
        || content.get("truncated")? != false
        || content.get("entry_columns").is_some()
    {
        return None;
    }
    let mut rows = Vec::with_capacity(entries.len());
    for entry in entries {
        let path = entry.get("path")?.as_str()?;
        let kind = entry.get("kind")?.as_str()?;
        let bytes = entry.get("bytes")?.as_u64()?;
        let name = path.rsplit('/').next()?;
        let id = std::path::Path::new(root).join(path);
        if !matches!(kind, "file" | "directory")
            || path.split('/').any(|p| matches!(p, "" | "." | ".."))
            || entry
                != &json!({"path":path,"kind":kind,"bytes":bytes,"name":name,
                "ref":{"id":id.to_str()?,"source":source}})
        {
            return None;
        }
        rows.push(json!([path, kind, bytes]));
    }
    // A plain, complete listing has a single root (ref) and no cursor.
    // Keep all selection/traversal facts. Preserve the original envelope if
    // it carries any other information, e.g. diagnostics or location.
    if page.as_object()?.len() == 7
        && page.get("observed_at").is_some_and(Value::is_string)
        && content.as_object()?.len() == 7
        && content.get("order").is_some_and(Value::is_string)
        && content.get("glob").is_some_and(Value::is_string)
        && content.get("visited").is_some_and(Value::is_u64)
    {
        page = json!({"ref":page["ref"],"observed_at":page["observed_at"],"complete":true,
            "glob":content["glob"],"visited":content["visited"],"order":content["order"],
            "count":rows.len(),"entry_columns":["relative path","kind","bytes"],"entries":rows});
    } else {
        page["content"]["entry_columns"] =
            json!(["path relative to root (same source)", "kind", "bytes"]);
        page["content"]["entries"] = Value::Array(rows);
    }
    let short = serde_json::to_string(&page).ok()?;
    (short.len() < raw.len()).then_some(short)
}

// A query can contain gaps, and a page can end in the middle of a line.
// Require the call itself to select a range and prove every numbered prefix.
fn line_range(raw: &str, row: &SExpr, call: &SExpr) -> Option<String> {
    if !raw.starts_with("[path=")
        || atom(call, "name")? != "read"
        || atom(call, "id")? != atom(row, "caused-by")?
    {
        return None;
    }
    let mut args = parse_tool_arguments(atom(call, "arguments")?).ok()?;
    args.remove(crate::session_io::native::METADATA_KEY);
    let read = crate::tool::parse_file_read_args(&Data::Object(args).json())?;
    if read.query.is_some()
        || (read.start_line.is_none() && read.end_line.is_none())
        || read.offset.unwrap_or(0) != 0
    {
        return None;
    }
    let (file, rest) = raw.split_once('\n')?;
    let (bytes, digest) = file
        .strip_prefix(&format!("[path={}, bytes=", read.path))?
        .strip_suffix(']')?
        .split_once(", sha256=")?;
    bytes.parse::<usize>().ok()?;
    if digest.len() != 64
        || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        || read
            .expected_sha256
            .as_deref()
            .is_some_and(|expected| expected != digest)
    {
        return None;
    }
    let (page, selected) = rest.split_once('\n')?;
    let size = selected.chars().count();
    if page
        != format!(
            "[offset=0, shown_chars={size}, total_chars={size}, next_offset=null, complete=true]"
        )
    {
        return None;
    }
    let (range, lines) = selected.split_once('\n')?;
    let total = range
        .split_once(", total-lines=")?
        .1
        .strip_suffix(']')?
        .parse::<usize>()
        .ok()?;
    let start = read.start_line.unwrap_or(1);
    let end = read.end_line.unwrap_or(total).min(total);
    if start == 0 || end < start || range != format!("[lines={start}..{end}, total-lines={total}]")
    {
        return None;
    }
    let mut body = format!("{file}\n{range} [consecutive lines, selection complete]\n");
    let mut rows = lines.split_inclusive('\n');
    for n in start..=end {
        let line = rows.next()?;
        if !line.ends_with('\n') {
            return None;
        }
        body.push_str(line.strip_prefix(&format!("{n:>6} | "))?);
    }
    rows.next().is_none().then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sexpr::parse;

    fn entry(raw: &str, kind: &str) -> String {
        let fields = match kind {
            "change" => "(ref @e7) (seq 7) (kind file_change) (topic chat/file_change) (actor System-CodingTools)".to_owned(),
            tool => format!("(ref @e8) (seq 8) (kind tool_output) (topic chat/tool_output) (actor System-Executor) (tool-status success) (output-empty false) (caused-by c) (tool {tool})"),
        };
        format!("(observation (turn 1) (session s) {fields} (content (representation full) (total-chars {}) (text {})))",raw.chars().count(),SExpr::Atom(raw.into()))
    }

    #[test]
    fn directory_projection_requires_all_name_path_and_source_evidence() {
        let page = json!({"kind":"resource_read","view":"entries","ref":{"source":"workspace:node","id":".","revision":"v1"},
            "complete":true,"next":null,"content":{"root":".","count":1,"truncated":false,"visited":4,
            "entries":[{"path":"src/a 中.rs","name":"a 中.rs","kind":"file","bytes":12,
            "ref":{"source":"workspace:node","id":"./src/a 中.rs"}}]}});
        let small: Value = serde_json::from_str(&directory(&page.to_string()).unwrap()).unwrap();
        assert_eq!(
            small["content"]["entries"],
            json!([["src/a 中.rs", "file", 12]])
        );
        assert_eq!(small["ref"], page["ref"]);
        assert_eq!(small["content"]["visited"], 4);
        let mut complete = page.clone();
        complete["observed_at"] = json!("2026-12-27T08:00:00Z");
        complete["content"]["glob"] = json!("**/*.rs");
        complete["content"]["order"] = json!("source_iterator");
        let flat: Value = serde_json::from_str(&directory(&complete.to_string()).unwrap()).unwrap();
        assert_eq!(flat["entries"], small["content"]["entries"]);
        for field in ["observed_at", "ref", "complete"] {
            assert_eq!(flat[field], complete[field]);
        }
        for field in ["visited", "order", "glob", "count"] {
            assert_eq!(flat[field], complete["content"][field]);
        }
        complete["content"]["diagnostic"] = json!("keep me");
        let fallback: Value =
            serde_json::from_str(&directory(&complete.to_string()).unwrap()).unwrap();
        assert_eq!(fallback["content"]["diagnostic"], "keep me");
        for field in [
            "/content/entries/0/ref/source",
            "/content/entries/0/ref/id",
            "/content/entries/0/name",
            "/content/count",
            "/next",
            "/complete",
        ] {
            let mut changed = page.clone();
            *changed.pointer_mut(field).unwrap() = json!("other");
            assert!(directory(&changed.to_string()).is_none(), "{field}");
        }
        let mut extra = page;
        extra["content"]["entries"][0]["unknown"] = json!(true);
        assert!(directory(&extra.to_string()).is_none());
    }

    #[test]
    fn read_range_keeps_indentation_and_data_and_requires_a_complete_contiguous_selection() {
        let args = json!({"path":"p","start_line":8,"end_line":20});
        let call = |args: Value| {
            parse(&format!(
                "(tool-call (name read) (id c) (arguments {}))",
                SExpr::Atom(args.to_string())
            ))
            .unwrap()
        };
        let selected =
            "[lines=8..10, total-lines=10]\n     8 |   中文\n     9 | \n    10 |      1 | raw\n";
        let n = selected.chars().count();
        let raw=format!("[path=p, bytes=123, sha256={}]\n[offset=0, shown_chars={n}, total_chars={n}, next_offset=null, complete=true]\n{selected}","b".repeat(64));
        let row = parse(&entry(&raw, "read")).unwrap();
        let read = call(args);
        let short = line_range(&raw, &row, &read).unwrap();
        assert!(
            short.ends_with("\n  中文\n\n     1 | raw\n")
                && short.contains("lines=8..10, total-lines=10")
        );
        for wrong in [
            json!({"path":"p"}),
            json!({"path":"p","start_line":8,"query":"raw"}),
            json!({"path":"q","start_line":8}),
            json!({"path":"p","start_line":9}),
        ] {
            assert!(line_range(&raw, &row, &call(wrong)).is_none());
        }
        for invalid in [
            raw.replace("complete=true", "complete=false"),
            raw.replace("9 |", "8 |"),
            raw.replace("next_offset=null", "next_offset=10"),
        ] {
            assert!(line_range(&invalid, &row, &read).is_none());
        }
    }
}
