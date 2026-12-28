//! The native Read contract. Sources authorize bytes; format readers never choose a source.

mod decoders;
mod documents;
pub(crate) mod help;
mod local;
mod media;
mod pdf;

pub(crate) use decoders::Decoders;
pub use decoders::{DecodeInput, DecodePage, ReadDecoder};

use crate::llm::ModelAttachment;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

use super::ToolExecutionResult;

pub type ReadError = Box<dyn std::error::Error + Send + Sync>;
const MAX_ARGUMENT_BYTES: usize = 32_768;
pub(crate) const SMALL_TEXT_SOURCE_BYTES: usize = 512 * 1024;
// A UTF-8 input cannot contain more characters than source bytes.
pub(super) const FILE_TEXT_MAX_CHARS: usize = SMALL_TEXT_SOURCE_BYTES;
pub(crate) const INPUT_BUDGET: usize = 32 * 1024 * 1024;
pub(crate) const PAGE_BUDGET: usize = 24 * 1024;
const TEXT_BUDGET: usize = 2 * 1024 * 1024;
const OUTPUT_MEDIA_BUDGET: usize = 6 * 1024 * 1024;
pub(crate) const HOST_CAPABILITY: &str = "read_resource";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceRef {
    pub source: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

impl ResourceRef {
    pub(crate) fn new(source: impl Into<String>, id: impl Into<String>) -> Self {
        Self {
            source: source.into(),
            id: id.into(),
            revision: None,
        }
    }

    pub(crate) fn check_revision(&self, actual: &str) -> Result<(), ReadError> {
        if self
            .revision
            .as_deref()
            .is_some_and(|expected| expected != actual)
        {
            return Err(
                "READ_VERSION_CHANGED: the resource is no longer at the requested revision".into(),
            );
        }
        Ok(())
    }

    pub(crate) fn pinned(&self, revision: impl Into<String>) -> Self {
        Self {
            revision: Some(revision.into()),
            ..self.clone()
        }
    }
}

pub(crate) fn host_namespace(name: &str) -> bool {
    name.strip_prefix("host:").is_some_and(|suffix| {
        (1..=48).contains(&suffix.len())
            && suffix.as_bytes()[0].is_ascii_lowercase()
            && suffix
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadView {
    #[default]
    Auto,
    Metadata,
    Text,
    Image,
    Ocr,
    Frames,
    Clip,
    Transcript,
    Rows,
    Entries,
    Json,
    Bytes,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RowSort {
    pub column_id: String,
    pub descending: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReadSelection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recursive: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glob: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_directories: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_frames: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub columns: Option<[usize; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort: Option<RowSort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crop: Option<[u32; 4]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<u32>,
}

impl ReadSelection {
    fn validate(&self) -> Result<(), ReadError> {
        if self
            .glob
            .as_deref()
            .is_some_and(|g| g.is_empty() || g.len() > 4096 || g.chars().any(char::is_control))
            || self.page.is_some_and(|n| !(1..=100_000).contains(&n))
            || self.max_frames.is_some_and(|n| !(1..=6).contains(&n))
            || self.track.is_some_and(|n| n >= 64)
            || self.query.as_ref().is_some_and(|s| s.chars().count() > 500)
            || self.sort.as_ref().is_some_and(|s| {
                s.column_id.is_empty()
                    || s.column_id.len() > 64
                    || s.column_id.chars().any(char::is_control)
            })
            || self
                .columns
                .is_some_and(|[a, b]| a == 0 || b < a || b > 16_384 || b - a >= 64)
            || [
                &self.sheet,
                &self.entry,
                &self.pointer,
                &self.heading,
                &self.language,
            ]
            .into_iter()
            .flatten()
            .any(|s| s.len() > 4096 || s.chars().any(char::is_control))
            || self.language.as_deref().is_some_and(|s| {
                s.is_empty()
                    || s.len() > 40
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+'))
            })
        {
            return Err(
                "READ_INVALID_SELECTION: a selector is invalid or exceeds its budget".into(),
            );
        }
        Ok(())
    }

    pub(super) fn only(&self, names: &[&str]) -> Result<(), ReadError> {
        let value = serde_json::to_value(self)?;
        if value
            .as_object()
            .into_iter()
            .flatten()
            .any(|(key, _)| !names.contains(&key.as_str()))
        {
            return Err("READ_INVALID_SELECTION: a selector does not apply to this view".into());
        }
        Ok(())
    }

    pub(super) fn limit(&self, default: usize, max: usize) -> usize {
        self.limit.unwrap_or(default).min(max)
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReadRequest {
    // Captured before moving the reader onto its blocking thread.
    #[serde(skip)]
    pub(crate) result_chars: Option<usize>,
    path: Option<String>,
    url: Option<String>,
    uri: Option<String>,
    #[serde(rename = "ref")]
    reference: Option<ResourceRef>,
    pub cursor: Option<String>,
    #[serde(default)]
    pub view: ReadView,
    #[serde(default)]
    pub select: ReadSelection,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    pub expected_sha256: Option<String>,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    pub query: Option<String>,
    pub context_lines: Option<usize>,
    pub max_matches: Option<usize>,
    #[serde(default)]
    pub approval_scope: crate::approval::ApprovalScope,
}

impl ReadRequest {
    pub(crate) fn parse(arguments: &str) -> Result<Self, ReadError> {
        if arguments.len() > MAX_ARGUMENT_BYTES {
            return Err("READ_INVALID: arguments exceed the read budget".into());
        }
        let mut input: Self = serde_json::from_str(arguments)?;
        input.result_chars = super::CURRENT_RESULT_CHARS.try_with(|n| *n).ok().flatten();
        if [
            input.path.is_some(),
            input.url.is_some(),
            input.uri.is_some(),
            input.reference.is_some(),
        ]
        .into_iter()
        .filter(|present| *present)
        .count()
            != 1
        {
            return Err("read requires exactly one of path, url, uri or ref".into());
        }
        let reference = input.reference();
        if reference.id.trim().is_empty()
            || reference.id.len() > 4096
            || reference.id.chars().any(char::is_control)
            || reference
                .revision
                .as_ref()
                .is_some_and(|s| s.is_empty() || s.len() > 256 || s.chars().any(char::is_control))
        {
            return Err("READ_INVALID: invalid resource ID or revision".into());
        }
        match reference.source.as_str() {
            "file" => {
                if crate::model_input::parse_attachment_uri(&reference.id).is_some() {
                    return Err(
                        "READ_INVALID: use the attachment source for a Runtime attachment URI"
                            .into(),
                    );
                }
            }
            "attachment" => {
                if crate::model_input::parse_attachment_uri(&reference.id).is_none() {
                    return Err("READ_INVALID: invalid Runtime attachment reference".into());
                }
            }
            "url" => {
                super::web_read::validate_resource_url(&reference.id)?;
            }
            name if host_namespace(name) => {}
            name if name.strip_prefix("workspace:").is_some_and(valid_node_id) => {}
            _ => {
                return Err("READ_UNSUPPORTED_SOURCE: no reader for the resource namespace".into())
            }
        }
        input.select.validate()?;
        if (input.select.query.is_some() || input.select.sort.is_some())
            && (!host_namespace(&reference.source)
                || !matches!(input.view, ReadView::Rows | ReadView::Auto))
        {
            return Err("READ_INVALID_SELECTION: query and sort require registered rows".into());
        }
        let max_page = if input.file() && matches!(input.view, ReadView::Auto | ReadView::Text) {
            FILE_TEXT_MAX_CHARS
        } else {
            super::filesystem::READ_TEXT_MAX_CHARS
        };
        if input
            .limit
            .or(input.select.limit)
            .is_some_and(|n| !(1..=max_page).contains(&n))
            || input
                .cursor
                .as_ref()
                .is_some_and(|v| v.is_empty() || v.len() > 128 || !v.is_ascii())
            || input
                .expected_sha256
                .as_ref()
                .is_some_and(|v| v.len() != 64 || !v.bytes().all(|b| b.is_ascii_hexdigit()))
            || input.query.as_ref().is_some_and(|v| v.len() > 1024)
            || input.start_line == Some(0)
            || input.end_line == Some(0)
        {
            return Err("READ_INVALID: invalid offset, limit, cursor, digest or query".into());
        }
        if input.cursor.is_some() && input.offset.is_some() {
            return Err("READ_INVALID: offset cannot override a continuation".into());
        }
        if let Some(limit) = input.limit {
            if input.select.limit.is_some() {
                return Err("READ_INVALID: provide the limit in one place".into());
            }
            input.select.limit = Some(limit);
        }
        if input.has_file_selectors() && (!input.file() || !input.legacy()) {
            return Err("READ_INVALID: use file selectors only with a legacy path read".into());
        }
        Ok(input)
    }

    pub(crate) fn reference(&self) -> ResourceRef {
        if let Some(reference) = &self.reference {
            let mut reference = reference.clone();
            if reference.source == "attachment"
                && crate::model_input::parse_attachment_uri(&reference.id).is_none()
                && !reference.id.contains("://")
            {
                reference.id = format!("morphz://attachment/{}", reference.id);
            }
            return reference;
        }
        if let Some(target) = self.url.as_deref().or(self.uri.as_deref()) {
            if crate::model_input::parse_attachment_uri(target).is_some() {
                return ResourceRef::new("attachment", target.trim());
            }
            return ResourceRef::new("url", target);
        }
        let path = self.path.as_deref().expect("validated read input");
        if crate::model_input::parse_attachment_uri(path).is_some() {
            ResourceRef::new("attachment", path.trim())
        } else {
            ResourceRef::new("file", path)
        }
    }

    pub(super) fn has_file_selectors(&self) -> bool {
        self.offset.is_some()
            || self.expected_sha256.is_some()
            || self.start_line.is_some()
            || self.end_line.is_some()
            || self.query.is_some()
            || self.context_lines.is_some()
            || self.max_matches.is_some()
    }

    pub(crate) fn legacy(&self) -> bool {
        self.path.is_some()
            && self.view == ReadView::Auto
            && self.cursor.is_none()
            && self.select.only(&["limit"]).is_ok()
    }

    pub(super) fn legacy_for(&self, kind: Format) -> bool {
        self.legacy()
            && (matches!(kind, Format::Text | Format::Json | Format::Unknown)
                || self.has_file_selectors()
                    && matches!(kind, Format::Csv | Format::Tsv | Format::Transcript))
    }

    pub(crate) fn file(&self) -> bool {
        let source = self.reference().source;
        matches!(source.as_str(), "file" | "attachment") || source.starts_with("workspace:")
    }

    /// A directory cursor advances a live source iterator; an expired or
    /// consumed continuation must not be transparently replayed. Stateless
    /// byte/row continuations and the initial read are safe to retry.
    pub(super) fn retry_safety(&self) -> crate::memory::ExecutionRetrySafety {
        if self.cursor.is_some() && self.file() {
            crate::memory::ExecutionRetrySafety::AtMostOnce
        } else {
            crate::memory::ExecutionRetrySafety::Idempotent
        }
    }
}

fn valid_node_id(value: &str) -> bool {
    (1..=256).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub(crate) fn workspace_target(arguments: &str) -> Result<Option<String>, ReadError> {
    let parsed = ReadRequest::parse(arguments)?;
    Ok(parsed
        .reference()
        .source
        .strip_prefix("workspace:")
        .map(str::to_owned))
}

pub(crate) fn source_target(
    invocation: &crate::execution_target::TargetInvocation,
) -> Result<String, ReadError> {
    let target = workspace_target(&invocation.tool_arguments)?
        .ok_or("READ_INVALID: no resource node was specified")?;
    if invocation.explicit_target && invocation.target_id != target {
        return Err(
            "READ_INVALID: target cannot override the node named by the resource reference".into(),
        );
    }
    Ok(target)
}

pub(super) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn result(value: Value) -> Result<Box<ToolExecutionResult>, ReadError> {
    let output = serde_json::to_string(&value)?;
    if output.len() > PAGE_BUDGET * 2 {
        return Err("READ_OUTPUT_LIMIT: select a smaller page".into());
    }
    Ok(ToolExecutionResult::text(output))
}

pub(super) fn observation(
    reference: &ResourceRef,
    view: &str,
    content: Value,
    next: Option<Value>,
) -> Value {
    json!({
        "kind": "resource_read", "ref": reference, "view": view,
        "observed_at": chrono::Utc::now(), "content": content,
        "complete": next.is_none(), "next": next,
    })
}

pub(super) fn continuation(reference: &ResourceRef, view: &str, select: Value) -> Value {
    json!({"ref":reference,"view":view,"select":select})
}

pub(super) fn attach(name: String, mime: &str, bytes: Vec<u8>) -> ModelAttachment {
    ModelAttachment {
        name,
        media_type: mime.into(),
        data_base64: STANDARD.encode(bytes),
    }
}

pub(super) fn with_media(
    value: Value,
    attachments: Vec<ModelAttachment>,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let text = result(value)?.text;
    Ok(ToolExecutionResult::with_attachments(text, attachments))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Format {
    Image,
    Pdf,
    Zip,
    Tar,
    Docx,
    Pptx,
    Xlsx,
    Csv,
    Tsv,
    Json,
    Video,
    Audio,
    Transcript,
    Text,
    Unknown,
}

pub(super) fn extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

// The SSH helper receives the same signature tests as the native reader.
// Signatures are byte ranges rather than extensions (including RIFF subtypes).
type ImageSignature = &'static [(usize, &'static [u8])];
pub(crate) const IMAGE_SIGNATURES: &[(&str, ImageSignature)] = &[
    ("image/png", &[(0, b"\x89PNG\r\n\x1a\n")]),
    ("image/jpeg", &[(0, b"\xff\xd8\xff")]),
    ("image/gif", &[(0, b"GIF87a")]),
    ("image/gif", &[(0, b"GIF89a")]),
    ("image/webp", &[(0, b"RIFF"), (8, b"WEBP")]),
];

fn supported_image_media_type(bytes: &[u8]) -> Option<&'static str> {
    IMAGE_SIGNATURES.iter().find_map(|(mime, parts)| {
        parts
            .iter()
            .all(|(offset, prefix)| bytes.get(*offset..).is_some_and(|s| s.starts_with(prefix)))
            .then_some(*mime)
    })
}

pub(super) fn format(name: &str, bytes: &[u8], mime: Option<&str>) -> Format {
    use Format::*;
    let ext = extension(name);
    let mime = mime.unwrap_or("");
    if supported_image_media_type(bytes).is_some() {
        return Image;
    }
    if bytes.starts_with(b"%PDF-") {
        return Pdf;
    }
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        return match (ext.as_str(), mime) {
            ("docx", _)
            | (_, "application/vnd.openxmlformats-officedocument.wordprocessingml.document") => {
                Docx
            }
            ("pptx", _)
            | (_, "application/vnd.openxmlformats-officedocument.presentationml.presentation") => {
                Pptx
            }
            ("xlsx", _)
            | (_, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") => Xlsx,
            _ => Zip,
        };
    }
    if bytes.get(257..262) == Some(b"ustar")
        || (ext == "tgz" || name.ends_with(".tar.gz")) && bytes.starts_with(b"\x1f\x8b")
    {
        return Tar;
    }
    if matches!(
        ext.as_str(),
        "wav" | "mp3" | "m4a" | "aac" | "ogg" | "opus" | "flac"
    ) || mime.starts_with("audio/")
        || bytes.get(8..12) == Some(b"WAVE")
    {
        return Audio;
    }
    if matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "webm" | "mkv" | "avi")
        || mime.starts_with("video/")
        || bytes.get(4..8) == Some(b"ftyp")
    {
        return Video;
    }
    if bytes.contains(&0) {
        return Unknown;
    }
    if let Err(error) = std::str::from_utf8(bytes) {
        if error.error_len().is_some() {
            return Unknown;
        }
    }
    match (ext.as_str(), mime) {
        ("csv", _) | (_, "text/csv") => Csv,
        ("tsv", _) | (_, "text/tab-separated-values") => Tsv,
        ("json", _) | (_, "application/json") => Json,
        ("srt" | "vtt", _) | (_, "text/vtt" | "application/x-subrip") => Transcript,
        _ => Text,
    }
}

pub(super) fn window(
    text: &str,
    offset: usize,
    chars: usize,
) -> Result<(&str, usize, bool), ReadError> {
    let start = text
        .char_indices()
        .nth(offset)
        .map(|(i, _)| i)
        .or_else(|| (offset == text.chars().count()).then_some(text.len()))
        .ok_or("READ_RANGE: text offset is outside this selection")?;
    let remaining = &text[start..];
    let mut n = 0;
    let mut end = 0;
    for (i, c) in remaining.char_indices().take(chars) {
        if i + c.len_utf8() > PAGE_BUDGET {
            break;
        }
        n += 1;
        end = i + c.len_utf8();
    }
    Ok((&remaining[..end], offset + n, end == remaining.len()))
}

/// The structured reader has a separate physical byte bound. Fit the serialized
/// receipt too, including JSON escapes, the pinned reference and continuation.
/// Offsets always describe the body actually disclosed, even if the next call
/// has a different Context budget.
fn fit_text_page(
    text: &str,
    offset: usize,
    selector: &ReadSelection,
    grant: Option<usize>,
    render: impl Fn(&str, usize, bool) -> Value,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let capacity = grant.unwrap_or(PAGE_BUDGET * 2);
    let default = grant.unwrap_or(super::filesystem::READ_TEXT_DEFAULT_CHARS);
    let limit = selector.limit(default, capacity);
    let (mut body, mut end, mut complete) = window(text, offset, limit)?;
    loop {
        let output = serde_json::to_string(&render(body, end, complete))?;
        let over = output
            .len()
            .saturating_sub(PAGE_BUDGET * 2)
            .max(output.chars().count().saturating_sub(capacity));
        if over == 0 && (end > offset || complete) {
            return Ok(ToolExecutionResult::text(output));
        }
        let shown = end - offset;
        if shown <= 1 {
            return Err(
                "READ_OUTPUT_LIMIT: insufficient space for a text page and continuation".into(),
            );
        }
        let keep = shown.saturating_sub(over).max(shown / 2);
        body = &body[..body.char_indices().nth(keep).unwrap().0];
        end = offset + keep;
        complete = false;
    }
}

pub(crate) fn seekable_text_page(
    reference: &ResourceRef,
    request: &ReadRequest,
    decoded: &str,
    size: u64,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let start = request.select.byte_offset.unwrap_or(0);
    if start > size || decoded.len() as u64 > size - start || (decoded.is_empty() && start < size) {
        return Err("READ_VERSION_CHANGED: inconsistent text span".into());
    }
    let select = serde_json::to_value(&request.select)?;
    fit_text_page(
        decoded,
        0,
        &request.select,
        request.result_chars,
        |body, _, _| {
            let end = start + body.len() as u64;
            observation(
                reference,
                "text",
                json!({"text":body,"start_byte":start,"end_byte":end,"size_bytes":size}),
                (end < size).then(|| {
                    let mut next = select.clone();
                    next["byte_offset"] = json!(end);
                    continuation(reference, "text", next)
                }),
            )
        },
    )
}

pub(super) fn text_page(
    reference: &ResourceRef,
    text: &str,
    selector: &ReadSelection,
    view: &str,
    coordinate: Value,
    result_chars: Option<usize>,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let offset = selector.offset.unwrap_or(0);
    let next = serde_json::to_value(selector)?;
    fit_text_page(
        text,
        offset,
        selector,
        result_chars,
        |body, end, complete| {
            observation(
                reference,
                view,
                json!({"text":body,"offset":offset,"end":end,"location":coordinate}),
                (!complete).then(|| {
                    let mut next = next.clone();
                    next["offset"] = json!(end);
                    continuation(reference, view, next)
                }),
            )
        },
    )
}

pub(crate) fn read_bytes(
    reference: &ResourceRef,
    name: &str,
    mime: Option<&str>,
    request: &ReadRequest,
    bytes: Vec<u8>,
    max_attachment: usize,
    decoders: &Decoders,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if bytes.len() > INPUT_BUDGET {
        return Err("READ_INPUT_LIMIT: source exceeds the bounded format reader".into());
    }
    let actual = format!("sha256:{}", digest(&bytes));
    reference.check_revision(&actual)?;
    let reference = reference.pinned(actual);
    read_pinned_bytes(
        &reference,
        name,
        mime,
        request,
        bytes,
        max_attachment,
        decoders,
    )
}

pub(super) fn read_pinned_bytes(
    reference: &ResourceRef,
    name: &str,
    mime: Option<&str>,
    request: &ReadRequest,
    bytes: Vec<u8>,
    max_attachment: usize,
    decoders: &Decoders,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let format = format(name, &bytes, mime);
    if request.cursor.is_some() {
        return Err(
            "READ_INVALID: this source/view uses a returned next request, not cursor".into(),
        );
    }
    if request.view != ReadView::Bytes && decoders.has(name, format) {
        return decoders.read(reference, name, mime, request, &bytes);
    }
    match (request.view, format) {
        (ReadView::Bytes, _) => {
            request.select.only(&["byte_offset", "limit"])?;
            let start = usize::try_from(request.select.byte_offset.unwrap_or(0))?;
            let remainder = bytes
                .get(start..)
                .ok_or("READ_RANGE: byte offset outside the resource")?;
            let span = &remainder[..remainder.len().min(request.select.limit(256, 1024))];
            let end = start + span.len();
            result(observation(
                reference,
                "bytes",
                json!({"start_byte":start,"end_byte":end,"hex":hex(span)}),
                (end < bytes.len()).then(|| {
                    continuation(
                        reference,
                        "bytes",
                        json!({"byte_offset":end,"limit":request.select.limit(256,1024)}),
                    )
                }),
            ))
        }
        (_, Format::Pdf | Format::Audio | Format::Video | Format::Image) => media::read(
            reference,
            name,
            format,
            request,
            &bytes,
            max_attachment.min(OUTPUT_MEDIA_BUDGET),
        ),
        (
            _,
            Format::Zip
            | Format::Tar
            | Format::Docx
            | Format::Pptx
            | Format::Xlsx
            | Format::Csv
            | Format::Tsv
            | Format::Transcript,
        ) => documents::read(
            reference,
            name,
            format,
            request,
            &bytes,
            max_attachment.min(OUTPUT_MEDIA_BUDGET),
        ),
        (ReadView::Json, Format::Json) => {
            request.select.only(&["pointer", "offset", "limit"])?;
            if bytes.len() > TEXT_BUDGET {
                return Err(
                    "READ_INPUT_LIMIT: select a smaller JSON document for field projection".into(),
                );
            }
            let value: Value = serde_json::from_slice(&bytes)?;
            let pointer = request.select.pointer.as_deref().unwrap_or("");
            let selected = value
                .pointer(pointer)
                .ok_or("READ_RANGE: JSON Pointer did not match")?;
            // A JSON selection is a projection. A raw text read must keep
            // every byte. Previously issued offsets address the indented
            // projection, so only switch when no continuation is involved.
            let page = |text: &str| {
                text_page(
                    reference,
                    text,
                    &request.select,
                    "json",
                    json!({"pointer":pointer}),
                    request.result_chars,
                )
            };
            if request.select.offset.unwrap_or(0) == 0 {
                let compact = serde_json::to_string(selected)?;
                if compact.len() <= PAGE_BUDGET {
                    let result = page(&compact)?;
                    if serde_json::from_str::<Value>(&result.text)?["complete"] == true {
                        return Ok(result);
                    }
                }
            }
            page(&serde_json::to_string_pretty(selected)?)
        }
        (ReadView::Metadata, _) | (ReadView::Auto, Format::Unknown) => {
            request.select.only(&[])?;
            result(observation(
                reference,
                "metadata",
                json!({
                    "name":name,"size_bytes":bytes.len(),"media_type":mime,
                    "semantic_reader_available":format != Format::Unknown,
                    "available_views":match format {
                        Format::Unknown=>vec!["metadata","bytes"],
                        Format::Json=>vec!["metadata","text","json","bytes"],
                        _=>vec!["metadata","text","bytes"],
                    },
                }),
                None,
            ))
        }
        (ReadView::Auto | ReadView::Text, Format::Text | Format::Json) => {
            request.select.only(&["offset", "limit"])?;
            let body = std::str::from_utf8(&bytes)?;
            text_page(
                reference,
                body,
                &request.select,
                "text",
                Value::Null,
                request.result_chars,
            )
        }
        _ => {
            Err("READ_UNSUPPORTED_VIEW: the requested view is not available for this format".into())
        }
    }
}

pub(super) fn hex(data: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(data.len() * 2);
    for b in data {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn attachment_metadata(
    request: &ReadRequest,
    metadata: &Value,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    request.select.only(&[])?;
    let revision = format!(
        "sha256:{}",
        metadata["sha256"]
            .as_str()
            .ok_or("READ_INVALID: missing attachment revision")?
    );
    let reference = request.reference();
    reference.check_revision(&revision)?;
    result(observation(
        &reference.pinned(revision),
        "metadata",
        json!({"kind":"attachment",
        "name":metadata["name"],"media_type":metadata["media_type"],"size_bytes":metadata["size_bytes"],
        "status":"stored_metadata_only; exceeds the native decoder input budget"}),
        None,
    ))
}

pub(crate) async fn run_blocking<F, T>(f: F) -> Result<T, ReadError>
where
    F: FnOnce() -> Result<T, ReadError> + Send + 'static,
    T: Send + 'static,
{
    static WORK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(32);
    let permit = tokio::time::timeout(std::time::Duration::from_secs(60), WORK.acquire())
        .await
        .map_err(|_| "READ_BUSY: too many format readers")??;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        f()
    })
    .await?
}

pub(super) use local::{file_stamp, token, LocalReader, ReadScope};
pub(in crate::tool) use media::ocr_available;
pub(crate) use media::{image_read, IMAGE_HEADER_BUDGET};
mod sources;
#[cfg(test)]
pub(crate) mod tests;
pub use sources::SourceBytes;
pub(crate) use sources::Sources;
pub use sources::{ReadSource, ReadSourceReply, ReadSourceRequest};
