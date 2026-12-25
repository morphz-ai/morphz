//! Model-facing compact views. Never modify the stored result or its offsets.
use super::ContextObservation;
use crate::model_input::{attachment_image_ref, attachment_uri};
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
    {
        return None;
    }
    if row.preview.contains("\"rows\":[") {
        return super::table::table_text(&row.preview);
    }
    if !row.preview.contains("\"view\":\"image\"") {
        return None;
    }
    original_image(&row.preview, &row.id)
}

// Original-image receipts contain a full digest in the content, the attachment
// metadata, the ID, and the readable URI. Drop exact duplicates only. The short
// image reference is never used to identify, verify, or authorize an asset.
fn original_image(raw: &str, event: &str) -> Option<String> {
    let mut page: Value = serde_json::from_str(raw).ok()?;
    if page.get("kind")? != "resource_read"
        || page.get("view")? != "image"
        || !page.get("complete")?.as_bool()?
        || !page.get("next")?.is_null()
        || !page.get("ref")?.is_object()
        || serde_json::to_string(&page).ok()? != raw
    {
        return None;
    }
    let body = page.get("content")?;
    let [image] = page.get("model_attachments")?.as_array()?.as_slice() else {
        return None;
    };
    let digest = body.get("sha256")?.as_str()?;
    let id = image.get("id")?.as_str()?;
    if !body.get("original")?.as_bool()?
        || image.get("sha256")? != digest
        || id.strip_prefix("attachment_")? != digest
        || image.get("source_event_id")? != event
        || image.get("uri")?.as_str()? != attachment_uri(event, id)?
        || image.get("image_ref")?.as_str()? != attachment_image_ref(image)?
        || image.get("media_type")? != body.get("media_type")?
        || image.get("size_bytes")?.as_u64()? != body.get("size_bytes")?.as_u64()?
    {
        return None;
    }
    let meta = page["model_attachments"][0].as_object_mut()?;
    for key in [
        "id",
        "sha256",
        "source_event_id",
        "media_type",
        "size_bytes",
    ] {
        meta.remove(key);
    }
    serde_json::to_string(&page).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Value {
        let digest = "f".repeat(64);
        let id = format!("attachment_{digest}");
        let meta = json!({"id":id,"name":"color.png","media_type":"image/png",
            "size_bytes":72,"sha256":digest,"workspace_path":"photos/color.png"});
        let images = crate::model_input::public_attachment_references(&[meta], "out1");
        json!({"kind":"resource_read","view":"image","complete":true,"next":null,
            "ref":{"source":"workspace:node","id":"color.png"},"content":{"original":true,
            "sha256":digest,"size_bytes":72,"media_type":"image/png"},"model_attachments":images})
    }

    #[test]
    fn image_receipt_preserves_pixels_link_read_uri_and_integrity() {
        let mut source = sample();
        source["model_attachments"][0]["extra"] = json!("keep");
        let small = original_image(&source.to_string(), "out1").unwrap();
        let mut page: Value = serde_json::from_str(&small).unwrap();
        let meta = &page["model_attachments"][0];
        assert_eq!(meta["image_ref"], "img-ffffffffffffffff");
        let (event, id) =
            crate::model_input::parse_attachment_uri(meta["uri"].as_str().unwrap()).unwrap();
        let event = event.to_owned();
        let id = id.to_owned();
        // Every removed field must be recoverable from the visible receipt.
        for k in ["media_type", "size_bytes", "sha256"] {
            page["model_attachments"][0][k] = page["content"][k].clone();
        }
        page["model_attachments"][0]["source_event_id"] = json!(event);
        page["model_attachments"][0]["id"] = json!(id);
        assert_eq!(page, source);
    }

    #[test]
    fn never_shorten_crops_ambiguous_or_mismatched_image_receipts() {
        let source = sample();
        assert!(original_image(&source.to_string(), "other").is_none());
        assert!(original_image(&format!(" {source}"), "out1").is_none());
        for (field, value) in [
            ("id", json!("other")),
            ("sha256", json!("f".repeat(16) + &"0".repeat(48))),
            ("image_ref", json!("wrong")),
            ("size_bytes", json!(1)),
            ("uri", json!("wrong")),
            ("source_event_id", json!("other")),
            ("media_type", json!("image/jpeg")),
        ] {
            let mut page = source.clone();
            page["model_attachments"][0][field] = value;
            assert!(
                original_image(&page.to_string(), "out1").is_none(),
                "{field}"
            );
        }
        let mut page = source.clone();
        page["content"]["original"] = json!(false);
        assert!(original_image(&page.to_string(), "out1").is_none());
        let mut page = source.clone();
        page["model_attachments"]
            .as_array_mut()
            .unwrap()
            .push(source["model_attachments"][0].clone());
        assert!(original_image(&page.to_string(), "out1").is_none());
    }
}
