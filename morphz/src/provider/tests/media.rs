use super::*;
use crate::config::InputModality::{self, *};
use ModelProtocol::*;

const GOOGLE: &str = "https://generativelanguage.googleapis.com/v1beta";
const OPENAI: &str = "https://api.openai.com/v1";
const PROXY: &str = "http://127.0.0.1:8317/v1";
const ASTRA: &str = "gpt-6.3-astra";

fn route(
    protocol: ModelProtocol,
    url: &str,
    model: &str,
    inputs: Option<&[InputModality]>,
) -> ProtocolClient {
    ProtocolClient::new(
        &ProviderConfig {
            base_url: url.to_owned(),
            protocol,
            models: BTreeMap::from([(
                model.to_owned(),
                ProviderModelConfig {
                    input_modalities: inputs.map(<[_]>::to_vec),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        },
        model.to_owned(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
}

fn attachment(mime: &str, data: &str) -> ModelAttachment {
    ModelAttachment {
        name: "proof".into(),
        media_type: mime.into(),
        data_base64: data.into(),
    }
}

fn request(client: &ProtocolClient, mime: &str, data: &str) -> Value {
    let marker = attachment_message(vec![attachment(mime, data)]).unwrap();
    client.request_for_model(&client.model_snapshot(), &[marker], &[])
}

#[test]
fn only_delivered_pixels_get_bound_labels() {
    let items = crate::llm::attachment_envelope(&[crate::llm::BoundAttachment {
        attachment: attachment("image/png", "YQ=="),
        image_ref: Some("img-ca978112ca1bbdca".into()),
    }])
    .unwrap();
    for protocol in [
        OpenaiResponses,
        OpenaiChat,
        AnthropicMessages,
        GeminiContent,
    ] {
        let enabled = media::InputPolicy::new(protocol, PROXY, ASTRA, Some(&[Image]));
        let blocks = enabled.attachment_blocks(&items).unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["text"], "[img-ca978112ca1bbdca]");
        assert!(blocks[1].to_string().contains("YQ=="));
        let disabled = media::InputPolicy::new(protocol, PROXY, ASTRA, Some(&[]));
        let omitted = disabled.attachment_blocks(&items).unwrap();
        assert_eq!(omitted.len(), 1);
        assert!(!omitted[0].to_string().contains("img-ca97"));
        assert!(!omitted[0].to_string().contains("YQ=="));
    }
}

#[test]
fn parallel_gemini_media_cannot_split_a_tool_result_group() {
    let client = route(GeminiContent, PROXY, "gemini", Some(&[Audio]));
    let assistant = Message {
        role: "assistant".into(),
        content: String::new(),
        name: None,
        tool_call_id: None,
        tool_calls: Some(
            ["a", "b"]
                .into_iter()
                .map(|id| ToolCall {
                    id: id.into(),
                    r#type: "function".into(),
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: json!({"path":id}).to_string(),
                    },
                })
                .collect(),
        ),
    };
    let result = |id: &str| Message {
        role: "tool".into(),
        name: Some("read".into()),
        content: json!({"clip":id}).to_string(),
        tool_call_id: Some(id.into()),
        tool_calls: None,
    };
    let marker = |data: &str| attachment_message(vec![attachment("audio/wav", data)]).unwrap();
    let mut messages = vec![
        assistant,
        result("a"),
        marker("YQ=="),
        result("b"),
        marker("Yg=="),
    ];
    let prepared = client
        .prepare_prompt_cache_messages("gemini", messages.clone(), &[], None, true)
        .unwrap();
    let body = client.request_for_model("gemini", &prepared, &[]);
    let turns = &body["contents"];
    assert_eq!(
        turns[1]["parts"][0]["functionResponse"]["response"]["clip"],
        "a"
    );
    assert_eq!(
        turns[1]["parts"][1]["functionResponse"]["response"]["clip"],
        "b"
    );
    assert_eq!(turns[2]["parts"][0]["inlineData"]["data"], "YQ==");
    assert_eq!(turns[3]["parts"][0]["inlineData"]["data"], "Yg==");
    messages.truncate(3);
    assert!(client
        .prepare_prompt_cache_messages("gemini", messages, &[], None, false)
        .is_err());
}

#[test]
fn compatible_routes_need_no_manual_media_flags_for_known_physical_models() {
    for (protocol, model, mime, wire) in [
        (OpenaiResponses, ASTRA, "audio/wav", "audio_url"),
        (OpenaiChat, "gpt-audio-mini", "audio/mpeg", "input_audio"),
        (OpenaiChat, "gemini-2.5-flash", "audio/wav", "input_audio"),
        (GeminiContent, "gemini-3.8-flash", "audio/wav", "inlineData"),
        (GeminiContent, "gemini-2.5-flash", "video/mp4", "inlineData"),
    ] {
        let body = request(&route(protocol, PROXY, model, None), mime, "YQ==").to_string();
        assert!(body.contains(wire) && body.contains("YQ=="), "{body}");
        let disabled = request(&route(protocol, PROXY, model, Some(&[])), mime, "YQ==").to_string();
        assert!(!disabled.contains("YQ==") && disabled.contains("No media bytes"));
    }
}

#[test]
fn native_audio_has_three_distinct_wire_contracts() {
    let data = "UklGRg==";
    let responses = request(
        &route(OpenaiResponses, OPENAI, ASTRA, None),
        "audio/x-wav",
        data,
    );
    assert_eq!(
        responses["input"][0],
        json!({"role":"user","content":[{"type":"input_audio","audio_url":"data:audio/wav;base64,UklGRg=="}]})
    );
    let chat = request(
        &route(OpenaiChat, OPENAI, "gpt-audio", None),
        "audio/mpeg",
        data,
    );
    assert_eq!(
        chat["messages"][0]["content"][0],
        json!({"type":"input_audio","input_audio":{"data":data,"format":"mp3"}})
    );
    let gemini = request(
        &route(GeminiContent, GOOGLE, "gemini-2.5-flash", None),
        "AUDIO/WAV; rate=16000",
        data,
    );
    assert_eq!(
        gemini["contents"][0]["parts"][0],
        json!({"inlineData":{"mimeType":"audio/wav","data":data}})
    );
    let compatible = request(
        &route(
            OpenaiChat,
            &format!("{GOOGLE}/openai"),
            "gemini-2.5-flash",
            None,
        ),
        "audio/wav",
        data,
    );
    assert_eq!(
        compatible["messages"][0]["content"][0]["input_audio"]["format"],
        "wav"
    );
}

#[test]
fn media_policy_checks_physical_route_model_protocol_and_mime() {
    let data = "dGhlIHByaXZhdGUgYnl0ZXM=";
    for (protocol, endpoint, model, inputs, mime) in [
        (
            OpenaiResponses,
            PROXY,
            "marketing-gpt-6.3-astra",
            None,
            "audio/wav",
        ),
        (
            OpenaiResponses,
            "https://api.openai.com/v1/proxy",
            "astra-alias",
            None,
            "audio/wav",
        ),
        (OpenaiResponses, OPENAI, ASTRA, Some(vec![]), "audio/wav"),
        (
            OpenaiResponses,
            OPENAI,
            ASTRA,
            Some(vec![]),
            "application/octet-stream",
        ),
        (
            OpenaiResponses,
            OPENAI,
            ASTRA,
            Some(vec![Image]),
            "audio/wav",
        ),
        (OpenaiResponses, OPENAI, ASTRA, None, "audio/pcm"),
        (
            OpenaiResponses,
            OPENAI,
            ASTRA,
            Some(vec![Video]),
            "video/mp4",
        ),
        (OpenaiChat, OPENAI, ASTRA, None, "audio/wav"),
        (OpenaiChat, PROXY, "model", Some(vec![Audio]), "audio/flac"),
        (OpenaiChat, PROXY, "model", Some(vec![Audio]), "image/png"),
        (
            GeminiContent,
            GOOGLE,
            "gemini-2.5-flash-image",
            None,
            "audio/wav",
        ),
        (
            GeminiContent,
            GOOGLE,
            "gemini-3.1-flash-image",
            None,
            "audio/wav",
        ),
        (
            GeminiContent,
            GOOGLE,
            "gemini-2.5-flash",
            None,
            "audio/unknown",
        ),
        (
            GeminiContent,
            GOOGLE,
            "gemini-2.5-flash",
            Some(vec![Image]),
            "application/pdf",
        ),
        (
            AnthropicMessages,
            PROXY,
            "claude",
            Some(vec![Audio]),
            "audio/wav",
        ),
        (
            AnthropicMessages,
            PROXY,
            "claude",
            Some(vec![]),
            "application/pdf",
        ),
    ] {
        let body = request(
            &route(protocol, endpoint, model, inputs.as_deref()),
            mime,
            data,
        )
        .to_string();
        assert!(
            !body.contains(data)
                && !body.contains("the private bytes")
                && body.contains("No media bytes")
                && body.contains("proof"),
            "{body}"
        );
    }
    let client = route(OpenaiResponses, PROXY, "private", Some(&[Audio]));
    let marker = attachment_message(vec![attachment("audio/mpeg", data)]).unwrap();
    let send = |model| {
        client
            .request_for_model(model, std::slice::from_ref(&marker), &[])
            .to_string()
    };
    assert!(send("private").contains(data));
    assert!(!send("other").contains(data));
    assert!(send("private").contains(data));
    for mime in ["video/mp4", "application/pdf", "audio/webm", "audio/m4a"] {
        let body = request(
            &route(GeminiContent, GOOGLE, "gemini-2.5-flash", None),
            mime,
            data,
        );
        assert_eq!(
            body["contents"][0]["parts"][0]["inlineData"]["mimeType"],
            mime
        );
    }
}

#[test]
fn input_modalities_config_and_discovery_preserve_explicit_text_only() {
    let declared: ProviderModelConfig =
        toml::from_str(r#"input_modalities=["audio","image","pdf","video"]"#).unwrap();
    assert_eq!(
        declared.input_modalities,
        Some(vec![Audio, Image, Pdf, Video])
    );
    assert!(toml::from_str::<ProviderModelConfig>(r#"input_modalities=["voice"]"#).is_err());
    let read = |row: Value| discovered_model_profile(&row, OpenaiResponses).input_modalities;
    assert_eq!(read(json!({})), None);
    assert_eq!(read(json!({"modalities":{"output":["audio"]}})), None);
    assert_eq!(
        read(json!({"modalities":{"input":["audio"]}})),
        Some(vec![Audio])
    );
    assert_eq!(
        read(json!({"capabilities":{"input_modalities":["text"]}})),
        Some(vec![])
    );
    assert_eq!(read(json!({"input_modalities":[]})), Some(vec![]));
    assert_eq!(read(json!({"inputModalities":["TEXT"]})), Some(vec![]));
    assert_eq!(
        read(json!({"architecture":{"input_modalities":["text","Audio","audio","pdf"]}})),
        Some(vec![Audio, Pdf])
    );
}

fn wav(rate: u32, seconds: u32) -> String {
    let size = rate * seconds * 2;
    let mut wav =
        b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\0\0\0\0\0\0\0\0\x02\0\x10\0data\0\0\0\0"
            .to_vec();
    for (start, value) in [(4, size + 36), (24, rate), (28, rate * 2), (40, size)] {
        wav[start..start + 4].copy_from_slice(&value.to_le_bytes());
    }
    wav.resize(44 + size as usize, 0);
    base64::engine::general_purpose::STANDARD.encode(wav)
}

#[test]
fn native_media_estimates_measure_duration_not_base64_and_do_not_mutate_wire() {
    for (protocol, tokens) in [
        (OpenaiResponses, 100),
        (GeminiContent, 320),
        (OpenaiChat, 320),
    ] {
        let client = route(protocol, PROXY, "m", Some(&[Audio]));
        let body = |rate, secs| request(&client, "audio/wav", &wav(rate, secs));
        let low = body(8000, 10);
        let high = body(48000, 10);
        let before = high.clone();
        let estimate = serialized_request_token_estimate(&high);
        assert_eq!(high, before);
        assert_eq!(serialized_request_token_estimate(&low), estimate);
        assert_eq!(
            estimate - serialized_request_token_estimate(&body(8000, 5)),
            tokens / 2
        );
        assert!((tokens..tokens + 256).contains(&estimate));
        assert_ne!(
            prompt_calibration_shape(protocol, "m", &low),
            prompt_calibration_shape(protocol, "m", &body(8000, 1))
        );
    }
    for (protocol, mime) in [
        (OpenaiResponses, "application/pdf"),
        (AnthropicMessages, "application/pdf"),
        (GeminiContent, "video/mp4"),
        (GeminiContent, "audio/flac"),
    ] {
        let client = route(protocol, PROXY, "m", Some(&[Audio, Video, Pdf]));
        let body = request(&client, mime, &"A".repeat(500_000));
        assert!(body.to_string().len() > 500_000);
        assert!((1000..50_000).contains(&serialized_request_token_estimate(&body)));
    }
    let schema = json!({"tools":[{"type":"input_audio","audio_url":format!("data:audio/wav;base64,{}",wav(8000,10))}]});
    assert!(serialized_request_token_estimate(&schema) > 40_000);
}
