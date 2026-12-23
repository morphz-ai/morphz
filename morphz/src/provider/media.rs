//! Native input is a property of the selected physical route, never of a logical alias.
//! A capability declaration can restrict a codec; it cannot invent a wire format.
use super::*;
use crate::config::InputModality::{self, *};

pub(super) fn discovered_modalities(row: &Value) -> Option<Vec<InputModality>> {
    let items = row
        .get("input_modalities")
        .or_else(|| row.get("inputModalities"))
        .or_else(|| row.pointer("/architecture/input_modalities"))
        .or_else(|| row.pointer("/capabilities/input_modalities"))
        .or_else(|| row.pointer("/modalities/input"))?
        .as_array()?;
    let mut result = Vec::new();
    for item in items {
        let modality = match item.as_str()?.to_ascii_lowercase().as_str() {
            "text" => continue,
            "image" => Image,
            "audio" => Audio,
            "video" => Video,
            "pdf" | "application/pdf" => Pdf,
            _ => continue,
        };
        if !result.contains(&modality) {
            result.push(modality);
        }
    }
    Some(result)
}

#[derive(Clone, Copy)]
pub(super) struct InputPolicy {
    pub(super) protocol: ModelProtocol,
    image: bool,
    audio: bool,
    video: bool,
    pdf: bool,
}

impl InputPolicy {
    pub(super) fn new(
        protocol: ModelProtocol,
        _base_url: &str,
        model: &str,
        declared: Option<&[InputModality]>,
    ) -> Self {
        // A gateway may retain the exact upstream physical ID. Match only
        // supported protocol/model pairs, never a UI alias or URL substring.
        let google = matches!(
            protocol,
            ModelProtocol::GeminiContent | ModelProtocol::OpenaiChat
        );
        let gemini = model.strip_prefix("models/").unwrap_or(model);
        let multimodal = google
            && matches!(
                gemini,
                "gemini-2.5-pro"
                    | "gemini-2.5-flash"
                    | "gemini-2.5-flash-lite"
                    | "gemini-3-flash-preview"
                    | "gemini-3.1-pro-preview"
                    | "gemini-3.1-flash-lite"
                    | "gemini-3.1-flash-lite-preview"
                    | "gemini-3.8-flash"
            );
        let chat_audio = protocol == ModelProtocol::OpenaiChat
            && matches!(
                model,
                "gpt-audio"
                    | "gpt-audio-mini"
                    | "gpt-4o-audio-preview"
                    | "gpt-4o-mini-audio-preview"
            );
        let accepts = |kind, default| declared.map_or(default, |inputs| inputs.contains(&kind));
        let audio = match protocol {
            ModelProtocol::OpenaiResponses => model == "gpt-6.3-astra",
            ModelProtocol::OpenaiChat => chat_audio || multimodal,
            ModelProtocol::GeminiContent => multimodal,
            ModelProtocol::AnthropicMessages => false,
        };
        let gemini_image = google
            && matches!(
                gemini,
                "gemini-3.1-flash-image" | "gemini-3.1-flash-image-preview"
            );
        // The same wire protocol is used for direct and compatible routes.
        Self {
            protocol,
            image: accepts(Image, !chat_audio),
            audio: protocol != ModelProtocol::AnthropicMessages && accepts(Audio, audio),
            video: protocol == ModelProtocol::GeminiContent
                && accepts(Video, multimodal || gemini_image),
            pdf: protocol != ModelProtocol::OpenaiChat
                && accepts(Pdf, !(google && gemini == "gemini-2.5-flash-image")),
        }
    }

    fn resolve(self, attachment: &ModelAttachment) -> (String, bool) {
        let media = attachment
            .media_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let mime = match media.as_str() {
            "audio/x-wav" | "audio/wave" => "audio/wav",
            "audio/mp3" => "audio/mpeg",
            "audio/mp4" | "audio/x-m4a" | "audio/m4a"
                if self.protocol == ModelProtocol::GeminiContent =>
            {
                "audio/m4a"
            }
            "audio/x-m4a" | "audio/m4a" => "audio/mp4",
            "audio/x-flac" => "audio/flac",
            "image/jpg" => "image/jpeg",
            other => other,
        };
        let supported = match mime {
            "audio/wav" | "audio/mpeg" => self.audio,
            "audio/mp4" => self.audio && self.protocol == ModelProtocol::OpenaiResponses,
            "audio/webm" | "audio/ogg" => self.audio && self.protocol != ModelProtocol::OpenaiChat,
            "audio/aac" | "audio/aiff" | "audio/flac" | "audio/m4a" | "audio/opus" => {
                self.audio && self.protocol == ModelProtocol::GeminiContent
            }
            "video/mp4" | "video/mpeg" | "video/quicktime" | "video/webm" | "video/mpg"
            | "video/x-flv" | "video/3gpp" | "video/wmv" | "video/avi" => self.video,
            "application/pdf" => self.pdf,
            "image/png" | "image/jpeg" | "image/webp" | "image/gif" => self.image,
            "image/heic" | "image/heif" | "image/avif" => {
                self.image && self.protocol == ModelProtocol::GeminiContent
            }
            "video/text/timestamp"
            | "application/x-javascript"
            | "application/x-typescript"
            | "application/x-python-code"
            | "application/x-ipynb+json"
            | "application/rtf" => self.protocol == ModelProtocol::GeminiContent,
            _ => {
                mime.starts_with("text/") || matches!(mime, "application/json" | "application/xml")
            }
        };
        (mime.to_owned(), supported)
    }

    pub(super) fn usage(
        self,
        messages: &[Message],
    ) -> Result<crate::model_input::ModelInputUsage, ProviderError> {
        crate::model_input::inspect_selected_model_inputs(messages, |item| self.resolve(item).1)
    }

    /// A label and the corresponding native image are adjacent parts of
    /// one user item, even if the enclosing history is regrouped later.
    pub(super) fn attachment_blocks(self, message: &Message) -> Option<Vec<Value>> {
        use crate::llm::{BoundAttachment, MODEL_ATTACHMENT_MESSAGE_NAME};
        if message.name.as_deref() != Some(MODEL_ATTACHMENT_MESSAGE_NAME) {
            return None;
        }
        let items: Vec<BoundAttachment> =
            serde_json::from_str(&message.content).unwrap_or_default();
        let mut blocks = Vec::with_capacity(items.len());
        for item in items {
            let attachment = &item.attachment;
            if let Some(label) = item.image_ref.filter(|_| {
                let (mime, supported) = self.resolve(attachment);
                supported && mime.starts_with("image/")
            }) {
                let text = format!("[{label}]");
                blocks.push(match self.protocol {
                    ModelProtocol::GeminiContent => json!({"text":text}),
                    ModelProtocol::OpenaiResponses => json!({"type":"input_text","text":text}),
                    _ => json!({"type":"text","text":text}),
                });
            }
            blocks.push(self.encode(attachment));
        }
        Some(blocks)
    }

    pub(super) fn encode(self, attachment: &ModelAttachment) -> Value {
        let (mime, supported) = self.resolve(attachment);
        if !supported {
            let text = format!("Runtime retained '{}' ({}). This input is unsupported or not enabled on the selected model route. No media bytes were sent.", attachment.name, mime);
            return match self.protocol {
                ModelProtocol::GeminiContent => json!({"text":text}),
                ModelProtocol::OpenaiResponses => json!({"type":"input_text","text":text}),
                _ => json!({"type":"text","text":text}),
            };
        }
        let mut copy;
        let normalized = if mime == attachment.media_type {
            attachment
        } else {
            copy = attachment.clone();
            copy.media_type = mime;
            &copy
        };
        match self.protocol {
            ModelProtocol::OpenaiResponses => {
                wire_codecs::openai_responses_attachment_block(normalized)
            }
            ModelProtocol::OpenaiChat => wire_codecs::openai_chat_attachment_block(normalized),
            ModelProtocol::GeminiContent => wire_codecs::gemini_attachment_part(normalized),
            ModelProtocol::AnthropicMessages => wire_codecs::anthropic_attachment_block(normalized),
        }
    }
}

// Inspect only the bounded RIFF header, never re-decode samples or invoke a
// decoder while sizing a request. The read tool writes little-endian PCM.
pub(super) fn wav_duration_ms(data: &str) -> Option<usize> {
    let head = base64::engine::general_purpose::STANDARD
        .decode(data.get(..data.len().min(4096))?)
        .ok()?;
    if head.get(..4)? != b"RIFF" || head.get(8..12)? != b"WAVE" {
        return None;
    }
    let mut offset = 12usize;
    let mut bytes_per_second: Option<usize> = None;
    while let Some(header) = head.get(offset..offset.checked_add(8)?) {
        let size = u32::from_le_bytes(header[4..8].try_into().ok()?) as usize;
        offset += 8;
        match &header[..4] {
            b"fmt " if size >= 16 => {
                let fmt = head.get(offset..offset + 16)?;
                if fmt[..2] != [1, 0] {
                    return None;
                }
                let rate = u32::from_le_bytes(fmt[4..8].try_into().ok()?) as usize;
                let align = u16::from_le_bytes(fmt[12..14].try_into().ok()?) as usize;
                if !(8_000..=192_000).contains(&rate) || !(1..=32).contains(&align) {
                    return None;
                }
                bytes_per_second = rate.checked_mul(align);
            }
            b"data" => {
                let bytes = data
                    .len()
                    .checked_div(4)?
                    .checked_mul(3)?
                    .checked_sub(data.len() - data.trim_end_matches('=').len())?;
                if size == 0 || offset.checked_add(size)? != bytes {
                    return None;
                }
                return Some(size.checked_mul(1000)?.div_ceil(bytes_per_second?));
            }
            _ => {}
        }
        offset = offset.checked_add(size)?.checked_add(size & 1)?;
    }
    None
}
