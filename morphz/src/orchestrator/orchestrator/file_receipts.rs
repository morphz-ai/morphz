//! Compact only the model's view of verified file receipts. Never rewrite a
//! previous block, parse user prose, or look up an event outside this view.
use crate::session_io::{native::parse_tool_arguments, Data};
use crate::sexpr::SExpr;
use serde_json::{json, Value};

#[derive(Default)]
pub(super) struct Files {
    previous: Option<Change>,
}

fn tag(node: &SExpr) -> Option<&str> {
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

fn atom<'a>(node: &'a SExpr, key: &str) -> Option<&'a str> {
    let SExpr::Atom(value) = field(node, key)? else {
        return None;
    };
    Some(value)
}

// ObservationFields emits only direct references to the first literal in
// this append stream. No history lookup or transitive alias resolution.
fn same_field(previous: &SExpr, current: &SExpr, sequence: u64) -> bool {
    let alias = |value: &SExpr| -> Option<u64> {
        let SExpr::List(items) = value else {
            return None;
        };
        let [SExpr::Atom(kind), SExpr::Atom(event)] = items.as_slice() else {
            return None;
        };
        let n = event.strip_prefix("@e")?.parse().ok()?;
        (kind == "same-as" && n > 0 && *event == format!("@e{n}")).then_some(n)
    };
    match (previous, current) {
        (SExpr::Atom(a), SExpr::Atom(b)) => a == b,
        (SExpr::Atom(_), _) => alias(current) == Some(sequence),
        _ => previous == current && alias(previous).is_some_and(|n| n < sequence),
    }
}

fn full_text(row: &SExpr) -> Option<&str> {
    let content = row.get_path(&["content"])?;
    let text = atom(content, "text")?;
    (atom(content, "representation")? == "full"
        && atom(content, "total-chars")?.parse::<usize>().ok()? == text.chars().count()
        && content.get_path(&["visible-chars"]).is_none())
    .then_some(text)
}

impl Files {
    pub(super) fn append(&mut self, tree: &mut SExpr) -> bool {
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
        self.project(row, source)
    }

    pub(super) fn project(&mut self, row: &mut SExpr, call: Option<&mut SExpr>) -> bool {
        let previous = self.previous.take();
        if tag(row) != Some("observation") {
            return false;
        }
        if atom(row, "kind") == Some("file_change") {
            self.previous = Change::capture(row);
            return false;
        }
        if atom(row, "kind") != Some("tool_output")
            || atom(row, "topic") != Some("chat/tool_output")
            || atom(row, "actor") != Some("System-Executor")
            || atom(row, "tool-status") != Some("success")
            || atom(row, "output-empty") != Some("false")
        {
            return false;
        }
        let tool = atom(row, "tool");
        if !matches!(tool, Some("read" | "edit" | "write")) {
            return false;
        }
        let Some(raw) = full_text(row) else {
            return false;
        };
        let short = if tool == Some("read") {
            if raw.starts_with('{') {
                directory(raw)
            } else {
                call.and_then(|source| line_range(raw, row, source))
            }
        } else {
            previous.and_then(|change| change.receipt(raw, row, call))
        };
        let Some(short) = short else { return false };
        let Some(SExpr::List(pair)) = row.get_path_mut(&["content", "text"]) else {
            return false;
        };
        pair[1] = SExpr::Atom(short);
        true
    }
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

struct Change {
    sequence: u64,
    session: SExpr,
    turn: String,
    principal: Option<SExpr>,
    operation: String,
    path: String,
    sha: String,
    diff: String,
    truncated_original_chars: Option<usize>,
}

impl Change {
    fn capture(row: &SExpr) -> Option<Self> {
        let sequence = atom(row, "seq")?.parse().ok()?;
        // Receipt projection runs before aliases are introduced.
        atom(row, "session")?;
        Self::capture_at(row, sequence)
    }

    fn capture_at(row: &SExpr, sequence: u64) -> Option<Self> {
        if atom(row, "topic")? != "chat/file_change"
            || atom(row, "actor")? != "System-CodingTools"
            || atom(row, "ref")? != format!("@e{sequence}")
        {
            return None;
        }
        let (header, diff) = full_text(row)?.split_once('\n')?;
        let (operation, rest) = header
            .strip_prefix("File change committed: operation=")?
            .split_once(" path=")?;
        let (path, sha) = rest.rsplit_once(" sha256=")?;
        if sha.len() != 64
            || !sha.bytes().all(|b| b.is_ascii_hexdigit())
            || !diff.starts_with(&format!("--- a/{path}\n+++ b/{path}\n@@ "))
        {
            return None;
        }
        let truncated_original_chars = if diff.ends_with('\n') {
            None
        } else {
            Some(crate::tool::truncated_file_diff_original_length(diff)?)
        };
        Some(Self {
            sequence,
            session: field(row, "session")?.clone(),
            turn: atom(row, "turn")?.to_owned(),
            principal: match row.get_path(&["principal"]) {
                Some(_) => Some(field(row, "principal")?.clone()),
                None => None,
            },
            operation: operation.into(),
            path: path.into(),
            sha: sha.into(),
            diff: diff.into(),
            truncated_original_chars,
        })
    }

    fn receipt(&self, text: &str, row: &SExpr, call: Option<&mut SExpr>) -> Option<String> {
        let (header, diff) = text.split_once('\n')?;
        let seq = atom(row, "seq")?.parse::<u64>().ok()?;
        if seq <= self.sequence
            || atom(row, "ref")? != format!("@e{seq}")
            || field(row, "session")? != &self.session
            || atom(row, "turn")? != self.turn
            || self
                .principal
                .as_ref()
                .is_some_and(|p| Some(p) != field(row, "principal"))
            || diff != self.diff
        {
            return None;
        }
        let rest = header.strip_suffix(&format!(" sha256={}", self.sha))?;
        let (prefix, bytes) = rest.rsplit_once(" bytes=")?;
        bytes.parse::<usize>().ok()?;
        let result = match (atom(row, "tool")?, self.operation.as_str()) {
            ("edit", "edit") => {
                let count = prefix
                    .strip_prefix(&format!(
                        "File edit succeeded: path={} replacements=",
                        self.path
                    ))?
                    .parse()
                    .ok()?;
                // A matching preview proves nothing about the omitted hunks.
                if let (None, Some(source), Some(id)) =
                    (self.truncated_original_chars, call, atom(row, "caused-by"))
                {
                    self.reference_edits(source, id, count);
                }
                format!("Edit succeeded: replacements={count}")
            }
            ("write", "create" | "overwrite")
                if prefix
                    == format!(
                        "File write succeeded: operation={} path={}",
                        self.operation, self.path
                    ) =>
            {
                format!("Write succeeded: operation={}", self.operation)
            }
            _ => return None,
        };
        Some(self.confirmation(&result, bytes))
    }

    fn confirmation(&self, result: &str, bytes: &str) -> String {
        if let Some(original) = self.truncated_original_chars {
            return format!(
                "{result} bytes={bytes} [path, sha256 and diff preview identical to @e{}] [diff truncated, original length {original} characters]",
                self.sequence
            );
        }
        format!(
            "{result} bytes={bytes} [path, sha256 and diff identical to @e{}]",
            self.sequence
        )
    }

    // The diff formatter appends a newline even for a partial last line.
    // Carry that distinction, and only reference an exact, ordered match.
    fn reference_edits(&self, call: &mut SExpr, id: &str, count: usize) -> Option<()> {
        if atom(call, "name")? != "edit" || atom(call, "id")? != id {
            return None;
        }
        let raw = atom(call, "arguments")?;
        let mut args = parse_tool_arguments(raw).ok()?;
        if args.remove("path")?.string()? != self.path {
            return None;
        }
        let Data::Array(edits) = args.get_mut("edits")? else {
            return None;
        };
        if edits.len() != count || edits.is_empty() {
            return None;
        }
        let mut rest = self.diff.splitn(3, '\n').nth(2)?;
        for edit in edits {
            let Data::Object(fields) = edit else {
                return None;
            };
            if fields
                .keys()
                .any(|k| !matches!(k.as_str(), "old_text" | "new_text" | "replace_all"))
            {
                return None;
            }
            let (hunk, body) = rest.split_once('\n')?;
            if !hunk.starts_with("@@ -") || !hunk.ends_with(" @@") {
                return None;
            }
            rest = body;
            for (key, sign) in [("old_text", '-'), ("new_text", '+')] {
                let Data::String(text) = fields.remove(key)? else {
                    return None;
                };
                rest = rest.strip_prefix(&crate::tool::prefix_lines(&text, sign))?;
                if text.ends_with('\n') {
                    fields.insert(format!("{key}_ends_in_lf"), Data::Boolean(true));
                }
            }
        }
        if !rest.is_empty() {
            return None;
        }
        let projection = SExpr::List(vec![
            SExpr::Atom("arguments-from-diff".into()),
            SExpr::Atom(format!("@e{}", self.sequence)),
            SExpr::Atom("same path, ordered -/+ hunks, final LF only if marked".into()),
            SExpr::Atom(Data::Object(args).json()),
        ]);
        if projection.to_string().len() >= raw.len() {
            return None;
        }
        *call.get_path_mut(&["arguments"])? = projection;
        Some(())
    }
}

/// Only the native sender can make this reference. Leave the canonical
/// observation self-contained for restart, a new root, or a retired call.
/// The arguments and their paired output must be in this same new group.
pub(crate) fn native_change(
    previous: &SExpr,
    receipt: &SExpr,
    native: &Value,
    sequence: u64,
) -> Option<(String, String)> {
    let event = previous.get_path(&["inbox-append", "observation"])?;
    let row = receipt.get_path(&["inbox-append", "observation"])?;
    let seq = atom(event, "ref")?
        .strip_prefix("@e")?
        .parse::<u64>()
        .ok()?;
    let id = native["call_id"].as_str()?;
    let name = native["name"].as_str()?;
    if tag(previous)? != "context-delta"
        || atom(previous, "operation")? != "append-inbox-observation"
        || atom(event, "kind")? != "file_change"
        || seq >= sequence
        || atom(event, "seq").is_some_and(|n| n != seq.to_string())
        || atom(row, "ref")? != format!("@e{sequence}")
        || atom(event, "turn")? != atom(row, "turn")?
        || atom(row, "tool-status")? != "success"
        || atom(row, "actor").is_some_and(|a| a != "System-Executor")
        || atom(row, "caused-by").is_some_and(|cause| cause != id)
        || atom(row, "tool").is_some_and(|tool| tool != name)
    {
        return None;
    }
    let change = Change::capture_at(event, seq)?;
    if !same_field(&change.session, field(row, "session")?, seq)
        || change
            .principal
            .as_ref()
            .is_some_and(|p| !field(row, "principal").is_some_and(|q| same_field(p, q, seq)))
    {
        return None;
    }
    let body = row
        .get_path(&["tool-output"])
        .or_else(|| row.get_path(&["content"]))?;
    let result = atom(body, "text")?;
    let raw = native["arguments"].as_str()?;
    let args = parse_tool_arguments(raw).ok()?;
    if args.get("path")?.string()? != change.path {
        return None;
    }
    let (header, diff) = full_text(event)?.split_once('\n')?;
    let (head, _) = diff.split_once(" @@\n")?;
    let (line, old, new, label, field) = match (name, change.operation.as_str()) {
        ("write", "create") if args.get("mode")?.string()? == "create" => {
            use sha2::{Digest, Sha256};
            let new = args.get("content")?.string()?;
            if format!("{:x}", Sha256::digest(new.as_bytes())) != change.sha {
                return None;
            }
            (1, "", new, "Write succeeded: operation=create", "content")
        }
        ("edit", "edit") => {
            let Data::Array(edits) = args.get("edits")? else {
                return None;
            };
            let [Data::Object(edit)] = edits.as_slice() else {
                return None;
            };
            if edit
                .get("replace_all")
                .is_some_and(|v| v != &Data::Boolean(false))
            {
                return None;
            }
            let line = diff
                .lines()
                .nth(2)?
                .strip_prefix("@@ -")?
                .split_once(',')?
                .0
                .parse::<usize>()
                .ok()?;
            if line == 0 {
                return None;
            }
            (
                line,
                edit.get("old_text")?.string()?,
                edit.get("new_text")?.string()?,
                "Edit succeeded: replacements=1",
                "edits[0].old_text/new_text",
            )
        }
        _ => return None,
    };
    let bytes = result
        .strip_prefix(label)?
        .strip_prefix(" bytes=")?
        .split_once(' ')?
        .0;
    let size = bytes.parse::<usize>().ok()?;
    if result != change.confirmation(label, bytes)
        || (name == "write" && size != new.len())
        || crate::tool::single_change_preview(&change.path, line, old, new) != diff
    {
        return None;
    }
    // A compact edit can already point to its diff. Reproduce that exact
    // representation before reversing the reference, never form a cycle.
    let tool = row
        .get_path(&["tool-call"])
        .or_else(|| receipt.get_path(&["source", "tool-call"]))?;
    if tool.get_path(&["arguments-from-diff"]).is_some() {
        if name != "edit" || change.truncated_original_chars.is_some() {
            return None;
        }
        let mut original = tool.clone();
        *original.get_path_mut(&["arguments-from-diff"])? = SExpr::List(vec![
            SExpr::Atom("arguments".into()),
            SExpr::Atom(raw.into()),
        ]);
        change.reference_edits(&mut original, id, 1)?;
        if &original != tool {
            return None;
        }
    }
    let marker = if change.truncated_original_chars.is_some() {
        format!("\n{}", diff.rsplit_once('\n')?.1)
    } else {
        String::new()
    };
    let short =
        format!("{header}\n{head} @@\n[committed hunk matches native {name} {id} {field}]{marker}");
    let encode = |s| SExpr::List(vec![SExpr::Atom("text".into()), SExpr::Atom(s)]).to_string();
    let full = encode(full_text(event)?.to_owned());
    let compact = encode(short);
    (compact.len() < full.len()).then_some((full, compact))
}

#[cfg(test)]
mod tests {
    use super::super::ObservationFields;
    use super::*;
    use crate::sexpr::parse;

    fn entry(raw: &str, kind: &str) -> String {
        let fields = match kind {
            "change" => "(ref @e7) (seq 7) (kind file_change) (topic chat/file_change) (actor System-CodingTools)".to_owned(),
            tool => format!("(ref @e8) (seq 8) (kind tool_output) (topic chat/tool_output) (actor System-Executor) (tool-status success) (output-empty false) (caused-by c) (tool {tool})"),
        };
        format!("(observation (turn 1) (session s) {fields} (content (representation full) (total-chars {}) (text {})))",raw.chars().count(),SExpr::Atom(raw.into()))
    }

    fn delta(row: &str, source: &str) -> String {
        format!(
            "(context-delta (operation append-inbox-observation) {source} (inbox-append {row}))"
        )
    }

    fn change(diff: &str) -> (String, String) {
        let sha = "a".repeat(64);
        let change = entry(
            &format!("File change committed: operation=edit path=a b sha256={sha}\n{diff}"),
            "change",
        );
        let result = entry(
            &format!("File edit succeeded: path=a b replacements=1 bytes=242 sha256={sha}\n{diff}"),
            "edit",
        );
        (change, result)
    }

    #[test]
    fn diff_references_are_local_to_visible_rows_and_never_rewrite_the_first_one() {
        let diff = "--- a/a b\n+++ b/a b\n@@ -1,1 +1,1 @@\n-before\n+after\n";
        let (first, second) = change(diff);
        let mut seed = parse(&format!("(context (inbox {first} {second}))")).unwrap();
        ObservationFields::default().compact(&mut seed, "inbox");
        let text = seed.to_string();
        assert_eq!(text.matches(diff).count(), 1);
        assert!(
            text.contains("path, sha256 and diff identical to @e7]") && text.contains("(ref @e8)")
        );
        assert_eq!(text.matches(&"a".repeat(64)).count(), 1);
        assert!(text.contains("replacements=1 bytes=242"));
        let original = delta(&first, "");
        let mut stream = ObservationFields::default();
        let prefix = stream.append(&original).unwrap();
        assert!(prefix.contains(diff));
        let receipt = stream.append(&delta(&second, "")).unwrap();
        assert!(receipt.contains("diff identical to @e7]"));
        assert_eq!(
            prefix,
            ObservationFields::default().append(&original).unwrap()
        );
        assert!(ObservationFields::default()
            .append(&delta(&second, ""))
            .unwrap()
            .contains(diff));
        for altered in [
            second.replace("(session s)", "(session another)"),
            second.replace("(turn 1)", "(turn 2)"),
            second.replace("success)", "failed)"),
            second.replace("representation full", "representation preview"),
            second.replace("sha256=a", "sha256=b"),
            second.replace("path=a b", "path=a c"),
            second.replace("+after", "+other"),
            second.replace("chat/tool_output", "chat/user_message"),
            second.replace("(ref @e8) (seq 8)", "(ref @e6) (seq 6)"),
        ] {
            let mut stream = ObservationFields::default();
            stream.append(&original);
            let projected = stream.append(&delta(&altered, "")).unwrap();
            assert!(
                projected.contains("--- a/") && !projected.contains("identical to"),
                "{projected}"
            );
        }
        let (a, b) = change(&format!(
            "{diff}...[diff truncated; original length 8888 characters]"
        ));
        let mut stream = ObservationFields::default();
        stream.append(&delta(&a, ""));
        assert!(stream
            .append(&delta(&b, ""))
            .unwrap()
            .contains("diff truncated"));
    }

    #[test]
    fn exact_large_previews_share_only_the_visible_diff_never_the_arguments() {
        let header = "--- a/a b\n+++ b/a b\n@@ -1,1 +1,1 @@\n-before\n+";
        let head = format!("{header}{}", "文".repeat(8_000 - header.len()));
        let marker = "\n...[diff truncated; original length 9187 characters]";
        let preview = format!("{head}{marker}");
        let project = |a: &str, b: &str| {
            let mut stream = ObservationFields::default();
            let first = delta(a, "");
            let prefix = stream.append(&first).unwrap();
            let source = r#"(source (tool-call (id c) (name edit) (arguments "{\"path\":\"a b\",\"edits\":[{\"old_text\":\"before\",\"new_text\":\"TAIL-701\"}]}")))"#;
            let receipt = stream.append(&delta(b, source)).unwrap();
            assert_eq!(prefix, ObservationFields::default().append(&first).unwrap());
            assert!(receipt.contains("TAIL-701") && !receipt.contains("arguments-from-diff"));
            receipt
        };
        let (a, b) = change(&preview);
        let receipt = project(&a, &b);
        assert!(receipt.contains("diff preview identical to @e7"));
        assert!(receipt.contains("diff truncated, original length 9187 characters"));
        assert!(!receipt.contains(&head));
        for other in [
            b.replace("9187", "9188"),
            b.replacen("文", "字", 1),
            b.replace("(turn 1)", "(turn 2)"),
            b.replace("sha256=a", "sha256=b"),
        ] {
            let result = project(&a, &other);
            assert!(result.contains("diff truncated") && !result.contains("identical to"));
        }
        for invalid in [
            format!("{header}short{marker}"),
            preview.replace("9187", "8000"),
            preview.replace("9187", "09187"),
            preview.replace("characters]", "bytes]"),
        ] {
            let (left, right) = change(&invalid);
            assert!(!project(&left, &right).contains("identical to"));
        }
    }

    #[test]
    fn only_exact_matching_edits_can_borrow_hunks_and_the_last_lf_is_explicit() {
        let new = "abc()\\中".repeat(50);
        let (a, b) = change(&format!(
            "--- a/a b\n+++ b/a b\n@@ -1,1 +1,1 @@\n-before\n+{new}\n"
        ));
        let args = json!({"path":"a b","expected_sha256":"prior","edits":[{"old_text":"before\n","new_text":new}]});
        let project = |args: Value| {
            let source = format!(
                "(source (tool-call (id c) (name edit) (arguments {})))",
                SExpr::Atom(args.to_string())
            );
            let mut stream = ObservationFields::default();
            stream.append(&delta(&a, ""));
            stream.append(&delta(&b, &source)).unwrap()
        };
        let short = project(args.clone());
        assert!(short.contains("arguments-from-diff @e7") && short.contains("prior"));
        assert!(!short.contains("a b") && short.contains("same path"));
        assert!(short.contains("old_text_ends_in_lf") && !short.contains("new_text_ends_in_lf"));
        assert!(!short.contains("abc()"));
        for field in ["new_text", "old_text_ends_in_lf"] {
            let mut altered = args.clone();
            altered["edits"][0][field] = json!("different");
            let s = project(altered);
            assert!(s.contains("different") && !s.contains("arguments-from-diff"));
        }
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
