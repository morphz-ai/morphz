//! Trusted format extension. The Runtime opens and versions the resource;
//! a codec receives bounded bytes, not a filesystem path or a source client.
use super::*;
use std::collections::BTreeMap;
use std::sync::Arc;

pub struct DecodeInput<'a> {
    pub bytes: &'a [u8],
    pub media_type: Option<&'a str>,
    pub view: ReadView,
    pub select: &'a ReadSelection,
}

pub struct DecodePage {
    pub content: Value,
    pub next_offset: Option<usize>,
}

pub trait ReadDecoder: Send + Sync {
    /// A lowercase, non-built-in file extension, without the dot.
    fn extension(&self) -> &str;
    /// Explicitly supported, non-auto, non-byte views. The first is the default.
    fn views(&self) -> &[ReadView];
    /// Decode one page of already authorized bytes. Implementations are
    /// trusted Runtime code and must honor the input and output budgets,
    /// terminate promptly, and not open other files or network resources.
    fn decode(&self, input: DecodeInput<'_>) -> Result<DecodePage, ReadError>;
}

#[derive(Clone, Default)]
pub(crate) struct Decoders(Arc<BTreeMap<String, Arc<dyn ReadDecoder>>>);

impl Decoders {
    pub(crate) fn new(entries: Vec<Arc<dyn ReadDecoder>>) -> Result<Self, ReadError> {
        if entries.len() > 16 {
            return Err("too many registered Read decoders".into());
        }
        let mut decoders = BTreeMap::new();
        for decoder in entries {
            let extension = decoder.extension();
            let views = decoder.views();
            if !(1..=20).contains(&extension.len())
                || !extension
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                || !matches!(
                    format(&format!("file.{extension}"), b"plain text", None),
                    Format::Text
                )
                || matches!(
                    extension,
                    "txt"
                        | "text"
                        | "md"
                        | "markdown"
                        | "htm"
                        | "html"
                        | "png"
                        | "jpg"
                        | "jpeg"
                        | "gif"
                        | "webp"
                        | "pdf"
                        | "docx"
                        | "pptx"
                        | "xlsx"
                        | "zip"
                        | "tar"
                        | "tgz"
                )
                || views.is_empty()
                || views.len() > 11
                || views.iter().enumerate().any(|(i, v)| {
                    matches!(v, ReadView::Auto | ReadView::Bytes) || views[..i].contains(v)
                })
                || decoders.contains_key(extension)
            {
                return Err(
                    "invalid or conflicting registered Read decoder extension/views".into(),
                );
            }
            decoders.insert(extension.to_owned(), decoder);
        }
        Ok(Self(Arc::new(decoders)))
    }

    pub(in crate::tool) fn has(&self, name: &str, detected: Format) -> bool {
        matches!(detected, Format::Text | Format::Unknown) && self.0.contains_key(&extension(name))
    }

    pub(in crate::tool) fn supports_view(&self, view: ReadView) -> bool {
        self.0
            .values()
            .any(|decoder| decoder.views().contains(&view))
    }

    pub(super) fn read(
        &self,
        reference: &ResourceRef,
        name: &str,
        mime: Option<&str>,
        request: &ReadRequest,
        bytes: &[u8],
    ) -> Result<Box<ToolExecutionResult>, ReadError> {
        if bytes.len() > INPUT_BUDGET {
            return Err(
                "READ_INPUT_LIMIT: resource exceeds the format decoder input budget".into(),
            );
        }
        let decoder = &self.0[&extension(name)];
        let views = decoder.views();
        let view = if request.view == ReadView::Auto {
            views[0]
        } else {
            request.view
        };
        if !views.contains(&view) {
            return Err("READ_UNSUPPORTED_VIEW: not offered by the registered decoder".into());
        }
        let page = decoder.decode(DecodeInput {
            bytes,
            media_type: mime,
            view,
            select: &request.select,
        })?;
        if page.next_offset.is_some_and(|offset| {
            offset <= request.select.offset.unwrap_or(0) || offset > 1_000_000_000
        }) {
            return Err(
                "READ_DECODER_INVALID: continuation must advance within the offset budget".into(),
            );
        }
        let label = serde_json::to_value(view)?;
        let label = label.as_str().ok_or("READ_DECODER_INVALID: invalid view")?;
        let next = if let Some(offset) = page.next_offset {
            let mut select = serde_json::to_value(&request.select)?;
            select["offset"] = json!(offset);
            Some(continuation(reference, label, select))
        } else {
            None
        };
        result(observation(reference, label, page.content, next))
    }
}
