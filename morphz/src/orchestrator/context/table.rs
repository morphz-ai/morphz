//! Lossless model-side representation of consecutive, string-valued table
//! rows. The read API, durable tool result and Recall still use the original
//! JSON. A continuation describes the original resource, never the CSV below.
use super::ContextObservation;
use serde_json::Value;

pub(super) fn read_page(row: &ContextObservation) -> Option<String> {
    if row.kind != crate::event::TYPE_TOOL_OUTPUT
        || row.topic != "chat/tool_output"
        || row.tool_name.as_deref() != Some("read")
        || row.tool_status.as_deref() != Some("success")
        || row.truncated
        || row.representation != "full"
        || row.visible_chars != row.total_chars
        || row.preview.len() > crate::tool::resource_read::PAGE_BUDGET * 2
        || !row.preview.starts_with('{')
        || !row.preview.contains("\"rows\":[")
    {
        return None;
    }
    table_text(&row.preview)
}

fn table_text(raw: &str) -> Option<String> {
    let mut page: Value = serde_json::from_str(raw).ok()?;
    // Only a canonical resource page. Do not normalize arbitrary JSON,
    // duplicate keys, sparse rows, non-string cells or per-row metadata.
    if page.get("kind")? != "resource_read"
        || page.get("view")? != "rows"
        || !page.get("ref")?.is_object()
        || page.get("complete")?.as_bool()? != page.get("next")?.is_null()
        || serde_json::to_string(&page).ok()? != raw
    {
        return None;
    }
    let content = page.get_mut("content")?.as_object_mut()?;
    if content.contains_key("first_row") || content.contains_key("rows_csv") {
        return None;
    }
    let rows = content.remove("rows")?;
    let rows = rows.as_array()?;
    let first = rows.first()?.get("row")?.as_u64()?;
    if first == 0 {
        return None;
    }
    let mut writer = csv::WriterBuilder::new()
        .flexible(true)
        .from_writer(Vec::new());
    for (index, row) in rows.iter().enumerate() {
        if row.as_object()?.len() != 2
            || row.get("row")?.as_u64()? != first.checked_add(index as u64)?
        {
            return None;
        }
        let cells = row.get("values")?.as_array()?;
        // A zero-column projection cannot be distinguished from one
        // empty field in CSV. Retain its original representation.
        if cells.is_empty() {
            return None;
        }
        for cell in cells {
            writer.write_field(cell.as_str()?).ok()?;
        }
        writer.write_record(None::<&[u8]>).ok()?;
    }
    let mut text = String::from_utf8(writer.into_inner().ok()?).ok()?;
    if text.starts_with('\u{feff}') {
        return None;
    }
    text.pop()?; // final record terminator
    content.insert("first_row".into(), first.into());
    content.insert("rows_csv".into(), text.into());
    let encoded = serde_json::to_string(&page).ok()?;
    (encoded.len() < raw.len()).then_some(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Value {
        json!({
            "kind":"resource_read", "view":"rows", "observed_at":"2026-12-15T00:00:00Z",
            "ref":{"id":"report.csv","source":"workspace:test","revision":"file:abc"},
            "content":{"columns":[2,5],"header_included_as_first_row":true,
                "rows":[
                    {"row":8,"values":["001","text,\nquoted \"x\"","中文 😄", ""]},
                    {"row":9,"values":[""]},
                    {"row":10,"values":["x\r\ny","(evaluate 'a')","0"," "]},
                    {"row":11,"values":["a","b"]}]},
            "complete":false, "next":{"select":{"offset":11,"byte_offset":430,"columns":[2,5]}}
        })
    }

    #[test]
    fn read_page_csv_round_trip_preserves_every_cell_and_paging_field() {
        let page = sample();
        let raw = page.to_string();
        let text = table_text(&raw).unwrap();
        assert!(text.len() < raw.len());
        let atom = crate::sexpr::SExpr::Atom(text.clone());
        assert_eq!(crate::sexpr::parse(&atom.to_string()).unwrap(), atom);
        let mut decoded: Value = serde_json::from_str(&text).unwrap();
        let content = decoded["content"].as_object_mut().unwrap();
        let offset = content.remove("first_row").unwrap().as_u64().unwrap();
        let csv = content.remove("rows_csv").unwrap();
        let mut csv = csv::ReaderBuilder::new()
            .has_headers(false)
            .flexible(true)
            .from_reader(csv.as_str().unwrap().as_bytes());
        let rows=csv.records().enumerate().map(|(i,r)| {
            json!({"row":offset+i as u64, "values": r.unwrap().iter().collect::<Vec<_>>()})
        }).collect::<Vec<_>>();
        content.insert("rows".into(), rows.into());
        assert_eq!(decoded, page);
    }

    #[test]
    fn read_page_never_discards_unknown_rows_types_or_ambiguous_bytes() {
        for (path, value) in [
            ("/view", json!("text")),
            ("/content/rows/1/row", json!(10)),
            ("/content/rows/1/values", json!([])),
            ("/content/rows/1/values", json!([null])),
            ("/content/rows/1/values", json!([5])),
            ("/content/rows/0/values/0", json!("\u{feff}abc")),
            (
                "/content/rows/1",
                json!({"row":9,"values":["text"],"formula":"=A2"}),
            ),
            ("/complete", json!(true)),
            ("/content/rows", json!([])),
        ] {
            let mut page = sample();
            *page.pointer_mut(path).unwrap() = value;
            assert_eq!(table_text(&page.to_string()), None, "{path}");
        }
        for key in ["first_row", "rows_csv"] {
            let mut page = sample();
            page["content"][key] = json!("keep");
            assert!(table_text(&page.to_string()).is_none());
        }
        assert!(table_text(
            &sample()
                .to_string()
                .replacen("\"row\":8", "\"row\":3,\"row\":8", 1)
        )
        .is_none());
        assert!(table_text("{").is_none());
    }
}
