use super::*;

#[test]
fn prompt_cache_wire_audit_proves_strict_message_append_and_prior_boundary_match() {
    let first = json!({
        "model": "gpt-5.6-sol",
        "input": [
            {"role": "developer", "content": "fixed instructions"},
            {"role": "user", "content": "stable context"}
        ],
        "prompt_cache_key": "cohort-a",
        "stream": true
    });
    let second = json!({
        "model": "gpt-5.6-sol",
        "input": [
            {"role": "developer", "content": "fixed instructions"},
            {"role": "user", "content": "stable context"},
            {"role": "user", "content": "new suffix"}
        ],
        "prompt_cache_key": "cohort-a",
        "stream": true
    });
    let mut store = PromptCacheWireAuditStore::default();
    let cold = record_wire_audit(&mut store, &first);
    let warm = record_wire_audit(&mut store, &second);

    assert_eq!(cold.matched_prior_boundary_items, 0);
    assert_eq!(warm.longest_common_input_items, 2);
    assert!(warm.previous_is_strict_prefix);
    assert_eq!(warm.matched_prior_boundary_items, 2);
    assert_eq!(warm.matched_prior_boundary_sequence, Some(cold.sequence));
    assert_eq!(warm.latest_implicit_boundary_items, Some(3));
}

#[test]
fn prompt_cache_wire_audit_rejects_insertion_before_trailing_user_item() {
    let first = json!({
        "model": "gpt-5.6-sol",
        "input": [
            {"role": "developer", "content": "fixed instructions"},
            {"role": "user", "content": "stable context"},
            {"role": "user", "content": "))"}
        ],
        "prompt_cache_key": "cohort-b",
        "stream": true
    });
    let second = json!({
        "model": "gpt-5.6-sol",
        "input": [
            {"role": "developer", "content": "fixed instructions"},
            {"role": "user", "content": "stable context"},
            {"role": "user", "content": "new observation"},
            {"role": "user", "content": "))"}
        ],
        "prompt_cache_key": "cohort-b",
        "stream": true
    });
    let mut store = PromptCacheWireAuditStore::default();
    record_wire_audit(&mut store, &first);
    let audit = record_wire_audit(&mut store, &second);

    assert_eq!(audit.longest_common_input_items, 2);
    assert!(!audit.previous_is_strict_prefix);
    assert_eq!(audit.matched_prior_boundary_items, 0);
    assert_eq!(audit.latest_implicit_boundary_items, Some(4));
}

#[test]
fn prompt_cache_wire_audit_rejects_matching_input_when_request_properties_change() {
    let first = json!({
        "model": "gpt-5.6-sol",
        "reasoning": {"effort": "high"},
        "input": [{"role": "user", "content": "stable context"}],
        "prompt_cache_key": "cohort-c",
        "stream": true
    });
    let second = json!({
        "model": "gpt-5.6-sol",
        "reasoning": {"effort": "max"},
        "input": [
            {"role": "user", "content": "stable context"},
            {"role": "user", "content": "new suffix"}
        ],
        "prompt_cache_key": "cohort-c",
        "stream": true
    });
    let mut store = PromptCacheWireAuditStore::default();
    record_wire_audit(&mut store, &first);
    let audit = record_wire_audit(&mut store, &second);

    assert_eq!(audit.longest_common_input_items, 1);
    assert!(!audit.previous_is_strict_prefix);
    assert_eq!(audit.matched_prior_boundary_items, 0);
}

#[test]
fn prompt_cache_wire_audit_treats_changed_content_blocks_as_one_changed_message() {
    let first = json!({
        "model": "gpt-5.6-sol",
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "stable"},
            {"type": "input_text", "text": " observation one"},
            {"type": "input_text", "text": "))"}
        ]}],
        "prompt_cache_key": "cohort-d",
        "stream": true
    });
    let second = json!({
        "model": "gpt-5.6-sol",
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "stable"},
            {"type": "input_text", "text": " observation one"},
            {"type": "input_text", "text": " observation two"},
            {"type": "input_text", "text": "))"}
        ]}],
        "prompt_cache_key": "cohort-d",
        "stream": true
    });
    let mut store = PromptCacheWireAuditStore::default();
    record_wire_audit(&mut store, &first);
    let audit = record_wire_audit(&mut store, &second);

    assert_eq!(audit.longest_common_input_items, 0);
    assert!(!audit.previous_is_strict_prefix);
    assert_eq!(audit.longest_common_content_blocks, 2);
    assert!(!audit.previous_content_blocks_is_strict_prefix);
    assert_eq!(audit.matched_prior_boundary_items, 0);
    assert!(!audit.input_item_fingerprints.contains("stable"));
    assert!(!audit.input_item_fingerprints.contains("observation"));
    assert!(!audit.content_block_fingerprints.contains("stable"));
    assert!(!audit.content_block_fingerprints.contains("observation"));
}

#[test]
fn prompt_cache_wire_audit_proves_strict_content_block_append() {
    let first = json!({
        "model": "gpt-5.6-sol",
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "closed canonical context"},
            {"type": "input_text", "text": "structured delta one"}
        ]}],
        "prompt_cache_key": "cohort-content-append",
        "stream": true
    });
    let second = json!({
        "model": "gpt-5.6-sol",
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "closed canonical context"},
            {"type": "input_text", "text": "structured delta one"},
            {"type": "input_text", "text": "structured delta two"}
        ]}],
        "prompt_cache_key": "cohort-content-append",
        "stream": true
    });
    let mut store = PromptCacheWireAuditStore::default();
    record_wire_audit(&mut store, &first);
    let audit = record_wire_audit(&mut store, &second);

    assert_eq!(audit.longest_common_input_items, 0);
    assert!(!audit.previous_is_strict_prefix);
    assert_eq!(audit.longest_common_content_blocks, 2);
    assert!(audit.previous_content_blocks_is_strict_prefix);
}

#[test]
fn gpt_5_6_prompt_cache_preserves_prior_inbox_ends_and_caps_breakpoints() {
    let mut history = VecDeque::new();
    let (first_request, first_key) = prepare_incremental_request(
        &mut history,
        "context-a",
        &["one"],
        PromptCacheWireMode::ExplicitContentBoundaries,
    );
    assert_eq!(explicit_breakpoint_texts(&first_request).len(), 2);

    let (second_request, second_key) = prepare_incremental_request(
        &mut history,
        "different-context-b",
        &["one", "two"],
        PromptCacheWireMode::ExplicitContentBoundaries,
    );
    assert_eq!(first_key, second_key);
    let second_breakpoints = explicit_breakpoint_texts(&second_request);
    assert_eq!(second_breakpoints.len(), 3);
    assert!(second_breakpoints[1].ends_with("(observation one)"));
    assert_eq!(second_breakpoints[2], " (observation two)");

    let (third_request, _) = prepare_incremental_request(
        &mut history,
        "context-c",
        &["one", "two", "three"],
        PromptCacheWireMode::ExplicitContentBoundaries,
    );
    assert_eq!(explicit_breakpoint_texts(&third_request).len(), 4);

    let (fourth_request, _) = prepare_incremental_request(
        &mut history,
        "context-d",
        &["one", "two", "three", "four"],
        PromptCacheWireMode::ExplicitContentBoundaries,
    );
    let fourth_breakpoints = explicit_breakpoint_texts(&fourth_request);
    assert_eq!(fourth_breakpoints.len(), 4);
    assert!(fourth_breakpoints
        .iter()
        .any(|text| text.ends_with("(observation three)")));
    assert_eq!(fourth_breakpoints.last().unwrap(), " (observation four)");

    let (rebuilt_request, _) = prepare_incremental_request(
        &mut history,
        "context-e",
        &["changed", "two", "three", "four", "five"],
        PromptCacheWireMode::ExplicitContentBoundaries,
    );
    assert_eq!(explicit_breakpoint_texts(&rebuilt_request).len(), 2);
}

#[test]
fn prompt_cache_wire_modes_change_only_transport_metadata() {
    let mut explicit_history = VecDeque::new();
    let mut implicit_blocks_history = VecDeque::new();
    let mut implicit_messages_history = VecDeque::new();
    let mut implicit_history = VecDeque::new();

    let (explicit_first, explicit_key) = prepare_incremental_request(
        &mut explicit_history,
        "explicit-a",
        &["one"],
        PromptCacheWireMode::ExplicitContentBoundaries,
    );
    let (implicit_blocks_first, implicit_blocks_key) = prepare_incremental_request(
        &mut implicit_blocks_history,
        "implicit-blocks-a",
        &["one"],
        PromptCacheWireMode::ImplicitContentBoundaries,
    );
    let (implicit_messages_first, implicit_messages_key) = prepare_incremental_request(
        &mut implicit_messages_history,
        "implicit-messages-a",
        &["one"],
        PromptCacheWireMode::ImplicitMessageBoundaries,
    );
    let (implicit_first, implicit_key) = prepare_incremental_request(
        &mut implicit_history,
        "implicit-a",
        &["one"],
        PromptCacheWireMode::ImplicitText,
    );

    let explicit_visible = model_visible_responses_contract(&explicit_first);
    let implicit_blocks_visible = model_visible_responses_contract(&implicit_blocks_first);
    let implicit_messages_visible = model_visible_responses_contract(&implicit_messages_first);
    let implicit_visible = model_visible_responses_contract(&implicit_first);
    assert_eq!(explicit_visible, implicit_blocks_visible);
    assert_eq!(explicit_visible, implicit_messages_visible);
    assert_eq!(explicit_visible, implicit_visible);
    assert_eq!(
        json_sha256(&explicit_visible),
        json_sha256(&implicit_blocks_visible)
    );
    assert_eq!(
        json_sha256(&explicit_visible),
        json_sha256(&implicit_messages_visible)
    );
    assert_eq!(
        json_sha256(&explicit_visible),
        json_sha256(&implicit_visible)
    );
    assert_ne!(explicit_key, implicit_blocks_key);
    assert_ne!(explicit_key, implicit_messages_key);
    assert_ne!(explicit_key, implicit_key);
    assert_ne!(implicit_blocks_key, implicit_key);
    assert_eq!(
        explicit_first.get("prompt_cache_key"),
        Some(&json!(explicit_key))
    );
    assert_eq!(
        implicit_blocks_first.get("prompt_cache_key"),
        Some(&json!(implicit_blocks_key))
    );
    assert_eq!(
        implicit_messages_first.get("prompt_cache_key"),
        Some(&json!(implicit_messages_key))
    );
    assert_eq!(
        implicit_first.get("prompt_cache_key"),
        Some(&json!(implicit_key))
    );
    assert!(explicit_first.get("prompt_cache_options").is_some());
    assert!(implicit_blocks_first.get("prompt_cache_options").is_none());
    assert!(implicit_first.get("prompt_cache_options").is_none());
    assert!(explicit_first
        .pointer("/input/1/content")
        .unwrap()
        .is_array());
    assert!(implicit_blocks_first
        .pointer("/input/1/content")
        .unwrap()
        .is_array());
    assert!(implicit_messages_first["input"].as_array().unwrap().len() > 2);
    assert!(implicit_messages_first["input"]
        .as_array()
        .unwrap()
        .iter()
        .skip(1)
        .all(|item| item["role"] == "user" && item["content"].is_string()));
    assert!(implicit_first
        .pointer("/input/1/content")
        .unwrap()
        .is_string());
    let explicit_block_texts = explicit_first["input"][1]["content"]
        .as_array()
        .unwrap()
        .iter()
        .map(|block| block["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    let implicit_block_texts = implicit_blocks_first["input"][1]["content"]
        .as_array()
        .unwrap()
        .iter()
        .map(|block| block["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(explicit_block_texts.concat(), implicit_block_texts.concat());
    assert!(implicit_block_texts.len() > explicit_block_texts.len());
    assert!(implicit_blocks_first["input"][1]["content"]
        .as_array()
        .unwrap()
        .iter()
        .all(|block| block.get("prompt_cache_breakpoint").is_none()));

    let (explicit_second, explicit_second_key) = prepare_incremental_request(
        &mut explicit_history,
        "explicit-b",
        &["one", "two"],
        PromptCacheWireMode::ExplicitContentBoundaries,
    );
    let (implicit_blocks_second, implicit_blocks_second_key) = prepare_incremental_request(
        &mut implicit_blocks_history,
        "implicit-blocks-b",
        &["one", "two"],
        PromptCacheWireMode::ImplicitContentBoundaries,
    );
    let (implicit_messages_second, implicit_messages_second_key) = prepare_incremental_request(
        &mut implicit_messages_history,
        "implicit-messages-b",
        &["one", "two"],
        PromptCacheWireMode::ImplicitMessageBoundaries,
    );
    let (implicit_second, implicit_second_key) = prepare_incremental_request(
        &mut implicit_history,
        "implicit-b",
        &["one", "two"],
        PromptCacheWireMode::ImplicitText,
    );
    assert_eq!(explicit_key, explicit_second_key);
    assert_eq!(implicit_blocks_key, implicit_blocks_second_key);
    assert_eq!(implicit_messages_key, implicit_messages_second_key);
    assert_eq!(implicit_key, implicit_second_key);
    assert_eq!(
        model_visible_responses_contract(&explicit_second),
        model_visible_responses_contract(&implicit_blocks_second)
    );
    assert_eq!(
        model_visible_responses_contract(&explicit_second),
        model_visible_responses_contract(&implicit_messages_second)
    );
    assert_eq!(
        model_visible_responses_contract(&explicit_second),
        model_visible_responses_contract(&implicit_second)
    );
    assert_eq!(explicit_breakpoint_texts(&explicit_second).len(), 3);
    assert!(explicit_breakpoint_texts(&implicit_blocks_second).is_empty());
    assert!(explicit_breakpoint_texts(&implicit_second).is_empty());
    let explicit_second_texts = explicit_second["input"][1]["content"]
        .as_array()
        .unwrap()
        .iter()
        .map(|block| block["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    let implicit_blocks_second_texts = implicit_blocks_second["input"][1]["content"]
        .as_array()
        .unwrap()
        .iter()
        .map(|block| block["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        explicit_second_texts.concat(),
        implicit_blocks_second_texts.concat()
    );
    assert!(implicit_blocks_second_texts.len() > explicit_second_texts.len());
    assert_eq!(implicit_blocks_second_texts[2], " (observation one)");
    assert_eq!(implicit_blocks_second_texts[3], " (observation two)");
}

#[test]
fn implicit_content_boundaries_keep_prior_inbox_blocks_append_only() {
    let mut history = VecDeque::new();
    let (first, first_key) = prepare_incremental_request(
        &mut history,
        "first",
        &["one"],
        PromptCacheWireMode::ImplicitContentBoundaries,
    );
    let (second, second_key) = prepare_incremental_request(
        &mut history,
        "second",
        &["one", "two"],
        PromptCacheWireMode::ImplicitContentBoundaries,
    );

    assert_eq!(first_key, second_key);
    assert!(history.is_empty());
    let first_blocks = first["input"][1]["content"].as_array().unwrap();
    let second_blocks = second["input"][1]["content"].as_array().unwrap();
    assert_eq!(first_blocks.len() + 1, second_blocks.len());
    assert_eq!(
        &first_blocks[..first_blocks.len() - 1],
        &second_blocks[..first_blocks.len() - 1]
    );
    assert_eq!(
        second_blocks[second_blocks.len() - 2]["text"],
        " (observation two)"
    );
    assert!(first_blocks
        .iter()
        .chain(second_blocks.iter())
        .all(
            |block| block["type"] == "input_text" && block.get("prompt_cache_breakpoint").is_none()
        ));
}

#[test]
fn implicit_message_boundaries_insert_before_the_canonical_trailing_item() {
    let mut history = VecDeque::new();
    let (first, first_key) = prepare_incremental_request(
        &mut history,
        "first",
        &["one"],
        PromptCacheWireMode::ImplicitMessageBoundaries,
    );
    let (second, second_key) = prepare_incremental_request(
        &mut history,
        "second",
        &["one", "two"],
        PromptCacheWireMode::ImplicitMessageBoundaries,
    );

    assert_eq!(first_key, second_key);
    assert!(history.is_empty());
    let first_items = first["input"].as_array().unwrap();
    let second_items = second["input"].as_array().unwrap();
    assert_eq!(first_items.len() + 1, second_items.len());

    // Historical observation items stay byte-identical, but the canonical
    // closing suffix remains the last User item. The new observation is
    // inserted before it, so the request as a whole is not a strict item
    // extension and the prior implicit end-of-message breakpoint cannot
    // match.
    assert_eq!(
        &first_items[..first_items.len() - 1],
        &second_items[..first_items.len() - 1]
    );
    assert_eq!(
        second_items[second_items.len() - 2]["content"],
        " (observation two)"
    );
    let mut audit_store = PromptCacheWireAuditStore::default();
    record_wire_audit(&mut audit_store, &first);
    let second_audit = record_wire_audit(&mut audit_store, &second);
    assert_eq!(
        second_audit.longest_common_input_items,
        first_items.len() - 1
    );
    assert!(!second_audit.previous_is_strict_prefix);
    assert_eq!(second_audit.matched_prior_boundary_items, 0);
    assert!(first_items
        .iter()
        .chain(second_items.iter())
        .all(|item| item["role"] == "system" || item["role"] == "user"));
    assert_eq!(
        model_visible_responses_contract(&first),
        model_visible_responses_contract(
            &prepare_incremental_request(
                &mut VecDeque::new(),
                "visible-first",
                &["one"],
                PromptCacheWireMode::ImplicitText,
            )
            .0
        )
    );
}

#[test]
fn configured_codex_message_transport_preserves_context_role_and_text() {
    let mut provider = ProviderConfig {
        protocol: ModelProtocol::OpenaiResponses,
        base_url: "https://provider.invalid/v1".to_string(),
        ..ProviderConfig::default()
    };
    let public = ProtocolClient::new(
        &provider,
        "gpt-5.6-sol".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    provider.models.insert(
        "gpt-5.6-sol".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ImplicitMessageBoundaries,
            ..ProviderModelConfig::default()
        },
    );
    let codex = ProtocolClient::new_with_adapter(
        &provider,
        "openai-codex",
        "gpt-5.6-sol".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    for observations in [&["one"][..], &["one", "two"][..]] {
        let messages = vec![
            Message {
                role: "system".to_string(),
                content: "stable system".to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            incremental_context_message("provisional", observations),
        ];
        let public_messages = public
            .prepare_prompt_cache_messages("gpt-5.6-sol", messages.clone(), &[], None, true)
            .unwrap();
        let codex_messages = codex
            .prepare_prompt_cache_messages("gpt-5.6-sol", messages, &[], None, true)
            .unwrap();
        let public_request = public.request_for_model("gpt-5.6-sol", &public_messages, &[]);
        let codex_request = codex.request_for_model("gpt-5.6-sol", &codex_messages, &[]);

        assert_eq!(public_request["input"].as_array().unwrap().len(), 2);
        assert!(codex_request["input"].as_array().unwrap().len() > 2);
        assert_eq!(
            public_request.pointer("/input/1/role"),
            Some(&json!("user"))
        );
        assert!(codex_request["input"]
            .as_array()
            .unwrap()
            .iter()
            .skip(1)
            .all(|item| item["role"] == "user" && item["content"].is_string()));
        let public_context = public_request
            .pointer("/input/1/content")
            .and_then(Value::as_array)
            .expect("default Delta preserves structured blocks")
            .iter()
            .map(|block| block["text"].as_str().unwrap())
            .collect::<String>();
        let codex_context = codex_request["input"]
            .as_array()
            .unwrap()
            .iter()
            .skip(1)
            .filter_map(|item| item["content"].as_str())
            .collect::<String>();
        assert_eq!(public_context, codex_context);
        assert_eq!(
            model_visible_responses_contract(&public_request)["input"][1],
            model_visible_responses_contract(&codex_request)["input"][1]
        );
        assert!(codex_request.get("prompt_cache_options").is_none());
        assert!(codex_request
            .to_string()
            .find("prompt_cache_breakpoint")
            .is_none());
    }
}

#[test]
fn default_delta_works_on_proxies_without_overriding_explicit_transport() {
    let mut provider = ProviderConfig {
        protocol: ModelProtocol::OpenaiResponses,
        base_url: "https://provider.invalid/v1".to_string(),
        ..ProviderConfig::default()
    };
    provider
        .models
        .insert("default".into(), ProviderModelConfig::default());
    provider.models.insert(
        "implicit".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ImplicitPrefix,
            ..ProviderModelConfig::default()
        },
    );
    provider.models.insert(
        "explicit".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ExplicitContentBoundaries,
            ..ProviderModelConfig::default()
        },
    );
    provider.models.insert(
        "message-blocks".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ImplicitMessageBoundaries,
            ..ProviderModelConfig::default()
        },
    );
    provider.models.insert(
        "structured-deltas".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::Delta,
            ..ProviderModelConfig::default()
        },
    );
    let codex = ProtocolClient::new_with_adapter(
        &provider,
        "openai-codex",
        "default".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let public = ProtocolClient::new(
        &provider,
        "default".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    assert!(codex.prefers_structured_delta_cache_transport(Some("default")));
    assert!(!codex.prefers_structured_delta_cache_transport(Some("implicit")));
    assert!(!codex.prefers_structured_delta_cache_transport(Some("explicit")));
    assert!(!codex.prefers_structured_delta_cache_transport(Some("message-blocks")));
    assert!(public.prefers_structured_delta_cache_transport(Some("default")));
    assert!(!public.prefers_structured_delta_cache_transport(Some("implicit")));
    assert!(codex.prefers_structured_delta_cache_transport(Some("structured-deltas")));
    assert!(public.prefers_structured_delta_cache_transport(Some("unconfigured")));
    assert!(codex.separates_delta_state("unconfigured"));
    assert!(public.prefers_structured_delta_cache_transport(Some("structured-deltas")));
}

#[test]
fn full_is_available_without_disabling_provider_native_breakpoints() {
    let mut provider = ProviderConfig {
        protocol: ModelProtocol::AnthropicMessages,
        base_url: "https://api.anthropic.com/v1".to_string(),
        ..ProviderConfig::default()
    };
    provider.models.insert(
        "model".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::Full,
            ..ProviderModelConfig::default()
        },
    );
    let client =
        ProtocolClient::new(&provider, "model".into(), None, &LlmConfig::default()).unwrap();
    assert!(!client.prefers_structured_delta_cache_transport(Some("model")));
    assert_eq!(
        client.prompt_cache_wire_mode("model"),
        PromptCacheWireMode::ExplicitContentBoundaries
    );
}

#[test]
fn structured_delta_cache_emits_one_user_item_with_multiple_text_blocks() {
    let mut provider = ProviderConfig {
        protocol: ModelProtocol::OpenaiResponses,
        base_url: "https://proxy.invalid/v1".to_string(),
        ..ProviderConfig::default()
    };
    provider.models.insert(
        "proxied-chatgpt".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::Delta,
            ..ProviderModelConfig::default()
        },
    );
    for adapter in ["openai-compatible", "openai-codex"] {
        let client = ProtocolClient::new_with_adapter(
            &provider,
            adapter,
            "proxied-chatgpt".to_string(),
            None,
            &LlmConfig::default(),
        )
        .unwrap();
        let message = segmented_text_message(
            "user",
            SegmentedModelText {
                mind_prefix: false,
                parts: vec![
                    ModelTextPart {
                        text: "(context (inbox))".to_string(),
                        cache_boundary_after: true,
                        cache_boundary_candidate_after: false,
                    },
                    ModelTextPart {
                        text: "\n(context-delta (inbox-append (observation)))".to_string(),
                        cache_boundary_after: true,
                        cache_boundary_candidate_after: true,
                    },
                ],
                prompt_cache_key: Some("structured-cohort".to_string()),
            },
        )
        .unwrap();
        let mut snapshot = segmented_model_text(&message).unwrap();
        snapshot.parts.truncate(1);
        let snapshot = segmented_text_message("user", snapshot).unwrap();
        let send = |m| {
            let prepared = client
                .prepare_prompt_cache_messages("proxied-chatgpt", vec![m], &[], None, true)
                .unwrap();
            client.request_for_model("proxied-chatgpt", &prepared, &[])
        };
        let first = send(snapshot);
        let mut marked = message.clone();
        let mut stream = message.clone();
        stream.name = Some(crate::llm::MODEL_APPEND_DELTA_NAME.into());
        let mut stream_parts = segmented_model_text(&stream).unwrap();
        stream_parts.prompt_cache_key = Some("morphz-delta-v1-tool-run".into());
        let mut last = None;
        for n in 0..=5 {
            let mut view = stream_parts.clone();
            if n == 0 {
                view.parts.truncate(1);
                stream.name = Some(crate::llm::MODEL_DELTA_TAIL_NAME.into());
            } else {
                stream.name = Some(crate::llm::MODEL_APPEND_DELTA_NAME.into());
            }
            stream.content = serde_json::to_string(&view).unwrap();
            let next = send(stream.clone());
            let items = next["input"].as_array().unwrap();
            assert_eq!(items.len(), n + 1);
            if let Some(prior) = last.as_ref() {
                let prior: &serde_json::Value = prior;
                assert_eq!(prior["input"].as_array().unwrap(), &items[..n]);
                assert_eq!(prior["prompt_cache_key"], next["prompt_cache_key"]);
            }
            if n > 0 {
                // Switching back to a turn with a new explicit evaluation
                // and no current receipts must not merge any tool items.
                let mut follow = view.clone();
                for text in ["previous reply", "new user input", "new evaluation"] {
                    let fact = text != "new evaluation";
                    follow.parts.push(ModelTextPart {
                        text: text.into(),
                        cache_boundary_after: fact,
                        cache_boundary_candidate_after: fact,
                    });
                }
                let mut rebound = stream.clone();
                rebound.name = Some(crate::llm::MODEL_DELTA_TAIL_NAME.into());
                rebound.content = serde_json::to_string(&follow).unwrap();
                let updated = send(rebound);
                let follow_items = updated["input"].as_array().unwrap();
                assert_eq!(follow_items.len(), n + 4);
                assert_eq!(&follow_items[..items.len()], items.as_slice());
                stream_parts.parts.push(ModelTextPart {
                    text: format!("result-{n}"),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: true,
                });
            }
            last = Some(next);
        }
        marked.name = Some(crate::llm::MODEL_DELTA_TAIL_NAME.to_owned());
        let mut marked_parts = segmented_model_text(&marked).unwrap();
        let request = send(message);
        assert!(client.separates_delta_state("proxied-chatgpt"));
        for text in ["current evaluation", "temporary receipt"] {
            marked_parts.parts.push(ModelTextPart {
                text: text.into(),
                cache_boundary_after: false,
                cache_boundary_candidate_after: false,
            });
        }
        marked.content = serde_json::to_string(&marked_parts).unwrap();
        let with_receipt = send(marked.clone());
        assert_eq!(with_receipt["input"].as_array().unwrap().len(), 3);
        for i in 0..2 {
            assert_eq!(
                with_receipt["input"][i]["content"][0],
                request["input"][0]["content"][i]
            );
        }
        assert_eq!(with_receipt["input"][2]["role"], "user");
        assert_eq!(
            with_receipt["input"][2]["content"][1]["text"],
            "temporary receipt"
        );
        assert_eq!(
            request["prompt_cache_key"],
            with_receipt["prompt_cache_key"]
        );
        marked_parts.parts.pop();
        marked_parts.parts[2].text = "next evaluation".into();
        marked.content = serde_json::to_string(&marked_parts).unwrap();
        let next = send(marked.clone());
        marked_parts.prompt_cache_key = Some("morphz-delta-v1-scope-a".into());
        marked.content = serde_json::to_string(&marked_parts).unwrap();
        let before = send(marked.clone());
        marked_parts.parts[0].text = "(context (inbox after-rebase))".into();
        marked.content = serde_json::to_string(&marked_parts).unwrap();
        let rebase = send(marked.clone());
        assert_ne!(before["input"], rebase["input"]);
        assert_eq!(before["prompt_cache_key"], rebase["prompt_cache_key"]);
        // A second mandatory seed part starts an independent user item.
        // Observations keep their own item even with a split seed.
        let mut long_seed = marked_parts.clone();
        long_seed.parts[0].text = "(context (mind (frame (id old))".into();
        long_seed.parts.insert(
            1,
            ModelTextPart {
                text: ") (inbox))".into(),
                cache_boundary_after: true,
                cache_boundary_candidate_after: false,
            },
        );
        let mut long = marked.clone();
        long.content = serde_json::to_string(&long_seed).unwrap();
        let continued = send(long.clone());
        assert_eq!(continued["input"].as_array().unwrap().len(), 4);
        assert_eq!(
            continued["input"][1]["content"].as_array().unwrap().len(),
            1
        );
        assert_eq!(continued["input"][2], before["input"][1]);
        assert_eq!(
            continued["input"][3]["content"][0]["text"],
            "next evaluation"
        );
        long_seed.parts.truncate(2);
        long_seed.parts[1].text = ") (inbox new))".into();
        long.content = serde_json::to_string(&long_seed).unwrap();
        let fresh = send(long.clone());
        let receipt = "\n(current-response-annotations (source (ref @e17)))";
        long_seed.parts.push(ModelTextPart {
            text: receipt.into(),
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
        long.content = serde_json::to_string(&long_seed).unwrap();
        assert_eq!(send(long.clone())["input"].as_array().unwrap().len(), 3);
        long.name = Some(crate::llm::MODEL_RETIRED_SEED_NAME.into());
        // No system / no Mind marker: never join a receipt based on
        // text length alone.
        assert_eq!(send(long.clone())["input"].as_array().unwrap().len(), 3);
        let mut short = long_seed.clone();
        short.mind_prefix = true;
        long_seed.parts[1].text = "more volatile than stable".repeat(5);
        long.content = serde_json::to_string(&long_seed).unwrap();
        assert_eq!(send(long.clone())["input"].as_array().unwrap().len(), 3);
        // Long Mind + a larger Inbox. Content boundaries survive inside
        // the second item. A later independent event is never folded in.
        long_seed.mind_prefix = true;
        let r = long_seed.parts.pop().unwrap();
        for label in ["chunkA", "chunkB", "chunkC"] {
            let mut block = long_seed.parts[1].clone();
            block.text = label.into();
            long_seed.parts.push(block);
        }
        long_seed.parts.push(r);
        long.content = serde_json::to_string(&long_seed).unwrap();
        let grouped = send(long.clone());
        assert_eq!(grouped["input"].as_array().unwrap().len(), 3);
        assert_eq!(grouped["input"][0], fresh["input"][0]);
        assert_eq!(grouped["input"][1]["content"].as_array().unwrap().len(), 4);
        assert_eq!(grouped["input"][2]["content"][0]["text"], receipt);
        let at_boundary = |seed: Message, system: &str| {
            let messages = vec![
                Message {
                    role: "system".into(),
                    content: system.into(),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                },
                seed,
            ];
            let prepared = client
                .prepare_prompt_cache_messages("proxied-chatgpt", messages, &[], None, false)
                .unwrap();
            client.request_for_model("proxied-chatgpt", &prepared, &[])
        };
        let mut small = long.clone();
        small.content = serde_json::to_string(&short).unwrap();
        let initial = at_boundary(small.clone(), "short");
        assert_eq!(initial["input"].as_array().unwrap().len(), 3);
        assert_eq!(initial["input"][2]["content"][1]["text"], receipt);
        client
            .record_prompt_cache_wire_audit("proxied-chatgpt", &initial)
            .unwrap();
        let short_warm = at_boundary(small.clone(), "short");
        assert_eq!(short_warm["input"].as_array().unwrap().len(), 4);
        assert_eq!(short_warm["input"][3]["content"][0]["text"], receipt);
        let mut plain = short.clone();
        let annotation = plain.parts.pop().unwrap();
        small.content = serde_json::to_string(&plain).unwrap();
        assert_eq!(
            at_boundary(small.clone(), "short")["input"]
                .as_array()
                .unwrap(),
            &short_warm["input"].as_array().unwrap()[..3]
        );
        let media = |first: Message, with_receipt: bool, system: &str| {
            let mut messages = vec![
                Message {
                    role: "system".into(),
                    content: system.into(),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                },
                first,
            ];
            for (data, id) in [
                ("YQ==", "img-ca978112ca1bbdca"),
                ("Yg==", "img-3e23e8160039594a"),
            ] {
                messages.push(
                    crate::llm::attachment_envelope(&[crate::llm::BoundAttachment {
                        attachment: crate::llm::ModelAttachment {
                            name: "image.png".into(),
                            media_type: "image/png".into(),
                            data_base64: data.into(),
                        },
                        image_ref: Some(id.into()),
                    }])
                    .unwrap(),
                );
            }
            if with_receipt {
                let mut tail = plain.clone();
                tail.parts = vec![annotation.clone()];
                tail.mind_prefix = false;
                let mut message = segmented_text_message("user", tail).unwrap();
                message.name = Some(crate::llm::MODEL_RETIRED_SEED_NAME.into());
                messages.push(message);
            }
            let prepared = client
                .prepare_prompt_cache_messages("proxied-chatgpt", messages, &[], None, false)
                .unwrap();
            client.request_for_model("proxied-chatgpt", &prepared, &[])
        };
        let images = media(small.clone(), true, "images");
        assert_eq!(images["input"].as_array().unwrap().len(), 3);
        let blocks = images["input"][2]["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 6);
        assert_eq!(blocks[0]["text"], "[img-ca978112ca1bbdca]");
        assert!(blocks[1]["image_url"].as_str().unwrap().ends_with("YQ=="));
        assert_eq!(blocks[2]["text"], "[img-3e23e8160039594a]");
        assert!(blocks[3]["image_url"].as_str().unwrap().ends_with("Yg=="));
        assert_eq!(blocks[4]["text"], short.parts[1].text);
        assert_eq!(blocks[5]["text"], receipt);
        assert_eq!(
            media(small.clone(), false, "images")["input"][2]["content"]
                .as_array()
                .unwrap(),
            &blocks[..5]
        );
        client
            .record_prompt_cache_wire_audit("proxied-chatgpt", &images)
            .unwrap();
        let after = media(small.clone(), true, "images");
        assert_eq!(after["input"].as_array().unwrap().len(), 4);
        assert_eq!(after["input"][1], images["input"][1]);
        assert_eq!(
            after["input"][2]["content"].as_array().unwrap(),
            &blocks[..5]
        );
        assert_eq!(after["input"][3]["content"][0], blocks[5]);
        small.name = Some(crate::llm::MODEL_DELTA_TAIL_NAME.into());
        let reuse = media(small.clone(), false, "images");
        assert_eq!(
            reuse["input"].as_array().unwrap(),
            &after["input"].as_array().unwrap()[..3]
        );
        // A fresh result between the old Seed and its image keeps the
        // original message order. A temporary status is never hoisted.
        let mut with_new = plain.clone();
        with_new.parts.push(ModelTextPart {
            text: "new read".into(),
            cache_boundary_after: true,
            cache_boundary_candidate_after: true,
        });
        small.content = serde_json::to_string(&with_new).unwrap();
        let fresh_media = media(small, true, "images");
        assert_eq!(fresh_media["input"][2]["content"][0], blocks[4]);
        assert_eq!(fresh_media["input"][3]["content"][0]["text"], "new read");
        assert_eq!(fresh_media["input"][4]["content"][0], blocks[0]);
        assert_eq!(fresh_media["input"][5]["content"][1], blocks[3]);
        assert_eq!(fresh_media["input"][6]["content"][0], blocks[5]);
        let cold = at_boundary(long.clone(), "primer");
        assert_eq!(cold["input"].as_array().unwrap().len(), 3);
        assert_eq!(cold["input"][2]["content"][4]["text"], receipt);
        // Planning, including repeated budget checks, is read-only.
        assert_eq!(at_boundary(long.clone(), "primer"), cold);
        client
            .record_prompt_cache_wire_audit("proxied-chatgpt", &cold)
            .unwrap();
        let warm = at_boundary(long.clone(), "primer");
        assert_eq!(warm["input"].as_array().unwrap().len(), 4);
        assert_eq!(warm["input"][1], cold["input"][1]);
        assert_eq!(warm["input"][2], grouped["input"][1]);
        assert_eq!(warm["input"][3], grouped["input"][2]);
        assert_eq!(
            at_boundary(long.clone(), "other")["input"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        let mut changed = long.clone();
        let mut other = long_seed.clone();
        other.parts[0].text.push_str("revised");
        changed.content = serde_json::to_string(&other).unwrap();
        assert_eq!(
            at_boundary(changed, "primer")["input"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        long_seed.parts.pop();
        let mut delta = long_seed.parts[1].clone();
        delta.cache_boundary_candidate_after = true;
        delta.text = "new event".into();
        long_seed.parts.push(delta);
        long.content = serde_json::to_string(&long_seed).unwrap();
        for tag in [
            crate::llm::MODEL_APPEND_DELTA_NAME,
            crate::llm::MODEL_DELTA_TAIL_NAME,
        ] {
            long.name = Some(tag.into());
            let next = send(long.clone());
            assert_eq!(next["input"][0], grouped["input"][0]);
            assert_eq!(next["input"][1], grouped["input"][1]);
            assert_eq!(next["input"][2]["content"][0]["text"], "new event");
        }
        assert_eq!(fresh["input"].as_array().unwrap().len(), 2);
        assert_eq!(fresh["input"][0], continued["input"][0]);
        assert_ne!(fresh["input"][1], continued["input"][1]);
        assert_eq!(fresh["prompt_cache_key"], continued["prompt_cache_key"]);
        marked_parts.prompt_cache_key = Some("morphz-delta-v1-scope-b".into());
        marked.content = serde_json::to_string(&marked_parts).unwrap();
        assert_ne!(send(marked)["prompt_cache_key"], rebase["prompt_cache_key"]);
        assert_eq!(next["input"][0], with_receipt["input"][0]);
        assert_eq!(next["input"][1], with_receipt["input"][1]);
        assert_eq!(next["input"][2]["content"][0]["text"], "next evaluation");
        assert_eq!(next["prompt_cache_key"], with_receipt["prompt_cache_key"]);
        assert!(first["prompt_cache_key"]
            .as_str()
            .is_some_and(|key| key.starts_with("morphz-v3-")));
        assert_eq!(first["prompt_cache_key"], request["prompt_cache_key"]);
        assert_eq!(
            first["input"][0]["content"][0],
            request["input"][0]["content"][0]
        );
        let input = request["input"].as_array().unwrap();
        let content = input[0]["content"].as_array().unwrap();

        assert_eq!(input.len(), 1);
        assert_eq!(input[0]["role"], "user");
        assert_eq!(content.len(), 2);
        assert_eq!(content[0]["text"], "(context (inbox))");
        assert!(content[1]["text"]
            .as_str()
            .unwrap()
            .contains("context-delta"));
        assert!(content
            .iter()
            .all(|block| block.get("prompt_cache_breakpoint").is_none()));
        assert!(request.get("prompt_cache_options").is_none());
        if adapter == "openai-codex" {
            assert_eq!(request["store"], false);
        }
    }
}

#[test]
fn structured_delta_cache_preserves_native_text_blocks_across_protocols() {
    let message = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![
                ModelTextPart {
                    text: "(context (inbox))".to_string(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: true,
                },
                ModelTextPart {
                    text: "\n(context-delta (inbox-append (observation)))".to_string(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: true,
                },
            ],
            prompt_cache_key: Some("structured-cohort".to_string()),
        },
    )
    .unwrap();

    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let provider = ProviderConfig {
            protocol,
            base_url: "https://provider.invalid/v1".to_string(),
            ..ProviderConfig::default()
        };
        let client =
            ProtocolClient::new(&provider, "model".to_string(), None, &LlmConfig::default())
                .unwrap();
        assert!(client.prefers_structured_delta_cache_transport(Some("model")));
        let request = client.request_for_model("model", std::slice::from_ref(&message), &[]);
        let blocks = match protocol {
            ModelProtocol::OpenaiChat => request.pointer("/messages/0/content"),
            ModelProtocol::AnthropicMessages => request.pointer("/messages/0/content"),
            ModelProtocol::GeminiContent => request.pointer("/contents/0/parts"),
            ModelProtocol::OpenaiResponses => unreachable!(),
        }
        .and_then(Value::as_array)
        .unwrap();
        assert_eq!(blocks.len(), 2, "protocol={protocol:?}");
        assert_eq!(blocks[0]["text"], "(context (inbox))");
        assert!(blocks[1]["text"]
            .as_str()
            .unwrap()
            .contains("context-delta"));
    }
}

#[test]
fn prompt_cache_cohort_tracks_model_reasoning_tools_and_stable_prefix() {
    let messages = vec![
        Message {
            role: "system".to_string(),
            content: "stable system".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        incremental_context_message("context-a", &["one"]),
    ];
    let base = prompt_cache_cohort_key(
        "gpt-5.6-sol",
        None,
        PromptCacheWireMode::ExplicitContentBoundaries,
        &messages,
        &[],
    )
    .unwrap();
    assert_eq!(base.len(), 64);
    assert_ne!(
        base,
        prompt_cache_cohort_key(
            "gpt-5.6-sol",
            None,
            PromptCacheWireMode::ImplicitContentBoundaries,
            &messages,
            &[],
        )
        .unwrap()
    );
    assert_ne!(
        base,
        prompt_cache_cohort_key(
            "gpt-5.6-sol",
            None,
            PromptCacheWireMode::ImplicitText,
            &messages,
            &[],
        )
        .unwrap()
    );
    assert_eq!(
        base,
        prompt_cache_cohort_key(
            "gpt-5.6-sol",
            None,
            PromptCacheWireMode::ExplicitContentBoundaries,
            &[
                messages[0].clone(),
                incremental_context_message("other-context", &["different"]),
            ],
            &[],
        )
        .unwrap()
    );
    assert_ne!(
        base,
        prompt_cache_cohort_key(
            "gpt-5.6-sol",
            Some(ReasoningEffort::High),
            PromptCacheWireMode::ExplicitContentBoundaries,
            &messages,
            &[],
        )
        .unwrap()
    );
    assert_ne!(
        base,
        prompt_cache_cohort_key(
            "gpt-5.6-terra",
            None,
            PromptCacheWireMode::ExplicitContentBoundaries,
            &messages,
            &[],
        )
        .unwrap()
    );
    assert_ne!(
        base,
        prompt_cache_cohort_key(
            "gpt-5.6-sol",
            None,
            PromptCacheWireMode::ExplicitContentBoundaries,
            &messages,
            &[ToolDefinition {
                name: "read".to_string(),
                description: "Read a file".to_string(),
                parameters: json!({"type": "object"}),
            }],
        )
        .unwrap()
    );
}

#[test]
fn configured_prompt_cache_strategy_controls_the_physical_endpoint() {
    let context = incremental_context_message("configured", &["one"]);
    let mut provider = ProviderConfig {
        protocol: ModelProtocol::OpenaiResponses,
        base_url: "https://provider.invalid/v1".to_string(),
        ..ProviderConfig::default()
    };
    provider.models.insert(
        "gpt-5.6-sol".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ImplicitPrefix,
            ..ProviderModelConfig::default()
        },
    );
    provider.models.insert(
        "provider-gpt56-alias".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ExplicitContentBoundaries,
            ..ProviderModelConfig::default()
        },
    );
    provider.models.insert(
        "codex-proxy-gpt56-alias".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ImplicitContentBoundaries,
            ..ProviderModelConfig::default()
        },
    );
    provider.models.insert(
        "codex-proxy-message-gpt56-alias".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::ImplicitMessageBoundaries,
            ..ProviderModelConfig::default()
        },
    );
    provider.models.insert(
        "disabled-gpt56-alias".to_string(),
        ProviderModelConfig {
            prompt_cache_strategy: PromptCacheStrategy::Disabled,
            ..ProviderModelConfig::default()
        },
    );

    let default_request = ProtocolClient::new(
        &provider,
        "default-gpt-5.6-sol".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model("default-gpt-5.6-sol", std::slice::from_ref(&context), &[]);
    assert!(default_request.get("prompt_cache_options").is_none());
    assert!(default_request["input"][0]["content"].is_array());
    assert!(!default_request
        .to_string()
        .contains("prompt_cache_breakpoint"));
    assert_eq!(
        model_visible_responses_contract(&default_request).pointer("/input/0/content"),
        Some(&json!(
            "stable-system-and-protocol (inbox (observation one)) dynamic-tail"
        ))
    );

    let implicit = ProtocolClient::new(
        &provider,
        "gpt-5.6-sol".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model("gpt-5.6-sol", std::slice::from_ref(&context), &[]);
    assert!(implicit.get("prompt_cache_options").is_none());
    assert_eq!(
        implicit.pointer("/input/0/content"),
        Some(&json!(
            "stable-system-and-protocol (inbox (observation one)) dynamic-tail"
        ))
    );

    let explicit = ProtocolClient::new(
        &provider,
        "provider-gpt56-alias".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model("provider-gpt56-alias", std::slice::from_ref(&context), &[]);
    assert_eq!(
        explicit.get("prompt_cache_options"),
        Some(&json!({"mode": "explicit", "ttl": "30m"}))
    );
    assert!(explicit
        .pointer("/input/0/content/0/prompt_cache_breakpoint")
        .is_some());

    let implicit_content_boundaries = ProtocolClient::new(
        &provider,
        "codex-proxy-gpt56-alias".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model(
        "codex-proxy-gpt56-alias",
        std::slice::from_ref(&context),
        &[],
    );
    assert!(implicit_content_boundaries
        .get("prompt_cache_options")
        .is_none());
    assert!(implicit_content_boundaries
        .pointer("/input/0/content")
        .unwrap()
        .is_array());
    assert!(implicit_content_boundaries["input"][0]["content"]
        .as_array()
        .unwrap()
        .iter()
        .all(|block| block.get("prompt_cache_breakpoint").is_none()));

    let implicit_message_boundaries = ProtocolClient::new(
        &provider,
        "codex-proxy-message-gpt56-alias".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model(
        "codex-proxy-message-gpt56-alias",
        std::slice::from_ref(&context),
        &[],
    );
    assert!(implicit_message_boundaries
        .get("prompt_cache_options")
        .is_none());
    assert!(
        implicit_message_boundaries["input"]
            .as_array()
            .unwrap()
            .len()
            > 1
    );
    assert!(implicit_message_boundaries["input"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["role"] == "user" && item["content"].is_string()));

    let codex = ProtocolClient::new_with_adapter(
        &provider,
        "openai-codex",
        "provider-gpt56-alias".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model("provider-gpt56-alias", &[context], &[]);
    assert!(codex.get("prompt_cache_options").is_none());
    assert!(codex.pointer("/input/0/content").unwrap().is_array());
    assert!(codex["input"][0]["content"]
        .as_array()
        .unwrap()
        .iter()
        .all(|block| block.get("prompt_cache_breakpoint").is_none()));

    let disabled_context = incremental_context_message("disabled", &["one"]);
    let disabled_codex = ProtocolClient::new_with_adapter(
        &provider,
        "openai-codex",
        "disabled-gpt56-alias".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model("disabled-gpt56-alias", &[disabled_context], &[]);
    assert!(disabled_codex
        .pointer("/input/0/content")
        .unwrap()
        .is_string());
}

#[test]
fn providers_without_explicit_breakpoint_support_receive_canonical_text() {
    let message = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![
                ModelTextPart {
                    text: "alpha".to_string(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: false,
                },
                ModelTextPart {
                    text: " beta".to_string(),
                    cache_boundary_after: false,
                    cache_boundary_candidate_after: false,
                },
            ],
            prompt_cache_key: Some("ignored".to_string()),
        },
    )
    .unwrap();

    let chat = build_request(
        ModelProtocol::OpenaiChat,
        "test",
        None,
        None,
        std::slice::from_ref(&message),
        &[],
    );
    assert_eq!(
        chat.pointer("/messages/0/content"),
        Some(&json!("alpha beta"))
    );
    assert!(chat.pointer("/messages/0/name").is_none());

    let anthropic = build_request(
        ModelProtocol::AnthropicMessages,
        "test",
        None,
        None,
        std::slice::from_ref(&message),
        &[],
    );
    assert_eq!(
        anthropic.pointer("/messages/0/content/0/text"),
        Some(&json!("alpha beta"))
    );

    let gemini = build_request(
        ModelProtocol::GeminiContent,
        "test",
        None,
        None,
        &[message],
        &[],
    );
    assert_eq!(
        gemini.pointer("/contents/0/parts/0/text"),
        Some(&json!("alpha beta"))
    );
}

#[test]
fn responses_authoritative_text_reconciles_partial_deltas_without_duplicates() {
    let complete = "\"准备完成。\"";
    let prefix = "\"准备完成。";
    for terminal_source in ["output_item.done", "completed", "output_text.done"] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        accumulator
            .apply_openai_responses(
                json!({"type":"response.output_text.delta", "output_index":0, "content_index":0, "delta":prefix}),
                &stream,
            )
            .unwrap();
        let message = json!({"type":"message", "status":"completed", "content":[{"type":"output_text", "text":complete}]});
        if terminal_source == "output_item.done" {
            accumulator
                .apply_openai_responses(
                    json!({"type":"response.output_item.done", "output_index":0, "item":message}),
                    &stream,
                )
                .unwrap();
        } else if terminal_source == "output_text.done" {
            accumulator
                .apply_openai_responses(
                    json!({"type":"response.output_text.done", "output_index":0, "content_index":0, "text":complete}),
                    &stream,
                )
                .unwrap();
        }
        accumulator
            .apply_openai_responses(
                if terminal_source == "completed" {
                    json!({"type":"response.completed", "response":{"status":"completed", "output":[message]}})
                } else {
                    json!({"type":"response.completed", "response":{"status":"completed"}})
                },
                &stream,
            )
            .unwrap();
        let response = accumulator.finish(&stream).unwrap();
        assert_eq!(response.content, complete, "source={terminal_source}");
        assert_eq!(
            serde_json::from_str::<Value>(&response.content).unwrap(),
            json!("准备完成。")
        );
        let visible = std::iter::from_fn(|| receiver.try_recv().ok())
            .filter_map(|event| match event {
                ModelStreamEvent::TextDelta { text } => Some(text),
                _ => None,
            })
            .collect::<String>();
        assert_eq!(
            visible, complete,
            "stream must append only the provider-authored suffix"
        );
    }
}

#[test]
fn responses_authoritative_text_preserves_indices_duplicates_and_tool_lifecycle() {
    let mut accumulator = StreamAccumulator::default();
    let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    for event in [
        json!({"type":"response.output_text.delta", "output_index":0, "content_index":0, "delta":"第一条。"}),
        json!({"type":"response.output_item.done", "output_index":0, "item":{"type":"message", "content":[{"type":"output_text", "text":"第一条。"}]}}),
        json!({"type":"response.output_item.added", "output_index":1, "item":{"type":"function_call", "call_id":"c1", "name":"read"}}),
        json!({"type":"response.function_call_arguments.delta", "output_index":1, "delta":"{\"path\":"}),
        json!({"type":"response.function_call_arguments.delta", "output_index":1, "delta":"\"README.md\"}"}),
        json!({"type":"response.function_call_arguments.done", "output_index":1, "arguments":"{\"path\":\"README.md\"}"}),
        json!({"type":"response.output_text.delta", "output_index":2, "content_index":0, "delta":"第二条。"}),
        json!({"type":"response.output_text.delta", "output_index":2, "content_index":1, "delta":"世"}),
    ] {
        accumulator.apply_openai_responses(event, &stream).unwrap();
    }
    for event in [
        json!({"type":"response.output_text.done", "output_index":2, "content_index":1, "text":"世界。"}),
        json!({"type":"response.output_text.done", "output_index":2, "content_index":1, "text":"世界。"}),
        json!({"type":"response.output_item.done", "output_index":2, "item":{"type":"message", "content":[{"type":"output_text", "text":"第二条。"},{"type":"output_text", "text":"世界。"}]}}),
        json!({"type":"response.completed", "response":{"status":"completed", "output":[
            {"type":"message", "content":[{"type":"output_text", "text":"第一条。"}]},
            {"type":"function_call", "call_id":"c1", "name":"read", "arguments":"{\"path\":\"README.md\"}"},
            {"type":"message", "content":[{"type":"output_text", "text":"第二条。"},{"type":"output_text", "text":"世界。"}]}
        ]}}),
    ] {
        accumulator.apply_openai_responses(event, &stream).unwrap();
    }
    let response = accumulator.finish(&stream).unwrap();
    assert_eq!(response.content, "第一条。第二条。世界。");
    assert_eq!(response.tool_calls.len(), 1);
    assert_eq!(response.tool_calls[0].arguments, "{\"path\":\"README.md\"}");
    let events = std::iter::from_fn(|| receiver.try_recv().ok()).collect::<Vec<_>>();
    let visible = events
        .iter()
        .filter_map(|event| match event {
            ModelStreamEvent::TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<String>();
    assert_eq!(visible, response.content);
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, ModelStreamEvent::ToolCallStarted { .. }))
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, ModelStreamEvent::ToolCallCompleted { .. }))
            .count(),
        1
    );
    let arguments = events
        .iter()
        .filter_map(|event| match event {
            ModelStreamEvent::ToolArgumentsDelta { delta, .. } => Some(delta.as_str()),
            _ => None,
        })
        .collect::<String>();
    assert_eq!(arguments, response.tool_calls[0].arguments);
}

#[test]
fn chat_tool_identity_cannot_change_after_its_first_delta() {
    for change in [
        json!({"index":0,"id":"second","function":{"name":"read"}}),
        json!({"index":0,"id":"first","function":{"name":"other"}}),
    ] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, _rx) = tokio::sync::mpsc::unbounded_channel();
        let events = [
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"first","function":{"name":"read","arguments":"{}"}}]}}]}),
            json!({"choices":[{"delta":{"tool_calls":[change]},"finish_reason":"tool_calls"}]}),
        ];
        let result = events
            .into_iter()
            .try_for_each(|event| accumulator.apply_openai_chat(event, &stream))
            .and_then(|()| accumulator.finish(&stream));
        assert!(result.is_err(), "accepted a renamed tool: {result:?}");
    }
}

#[test]
fn responses_authoritative_tools_reconcile_only_the_missing_argument_suffix() {
    let prefix = r#"{ "path":"资料"#;
    let complete = r#"{ "path":"资料/测试.txt", "n": 1 }"#;
    let identity = json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"read"});
    let mut closed = identity.clone();
    closed["arguments"] = json!(complete);
    for source in ["arguments.done", "output_item.done", "response.completed"] {
        let (stream, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        let mut events = vec![
            json!({"type":"response.output_item.added","output_index":0,"item":identity}),
            json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_1","delta":prefix}),
        ];
        let final_frame = match source {
            "arguments.done" => {
                json!({"type":"response.function_call_arguments.done","output_index":0,"item_id":"fc_1","arguments":complete})
            }
            "output_item.done" => {
                json!({"type":"response.output_item.done","output_index":0,"item":closed})
            }
            _ => {
                json!({"type":"response.completed","response":{"status":"completed","output":[closed]}})
            }
        };
        events.extend([final_frame.clone(), final_frame]);
        if source != "response.completed" {
            events.push(json!({"type":"response.completed","response":{"status":"completed"}}));
        }
        for event in events {
            accumulator.apply_openai_responses(event, &stream).unwrap();
        }
        let response = accumulator.finish(&stream).unwrap();
        assert_eq!(response.tool_calls[0].arguments, complete, "{source}");
        assert_eq!(response.tool_calls[0].id, "call_1");
        let mut emitted = String::new();
        let mut completed = 0;
        while let Ok(event) = rx.try_recv() {
            match event {
                ModelStreamEvent::ToolArgumentsDelta { delta, .. } => {
                    assert_eq!(completed, 0);
                    emitted.push_str(&delta);
                }
                ModelStreamEvent::ToolCallCompleted { .. } => completed += 1,
                _ => {}
            }
        }
        assert_eq!(emitted, complete, "{source}");
        assert_eq!(completed, 1, "{source}");
    }
}

#[test]
fn responses_authoritative_tools_reject_crossed_items_and_conflicting_snapshots() {
    let original = json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"read"});
    let args = r#"{"id":1}"#;
    let mut closed = original.clone();
    closed["arguments"] = json!(args);
    let mut conflicts = vec![
        json!({"type":"response.function_call_arguments.done","output_index":0,"item_id":"fc_2","arguments":args}),
        json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_2","delta":" "}),
        json!({"type":"response.function_call_arguments.done","output_index":0,"arguments":"{\"id\":2}"}),
        json!({"type":"response.completed","response":{"output":[]}}),
        json!({"type":"response.completed","response":{"output":[{"type":"message","content":[]}]}}),
    ];
    for (field, value) in [
        ("call_id", "call_2"),
        ("id", "fc_2"),
        ("name", "different"),
        ("arguments", r#"{"id":2}"#),
        ("status", "incomplete"),
    ] {
        let mut conflicting = closed.clone();
        conflicting[field] = json!(value);
        conflicts
            .push(json!({"type":"response.output_item.done","output_index":0,"item":conflicting}));
        conflicts.push(json!({"type":"response.completed","response":{"output":[conflicting]}}));
    }
    for conflict in conflicts {
        let (stream, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        let events = [
            json!({"type":"response.output_item.added","output_index":0,"item":original}),
            json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_1","delta":args}),
            conflict.clone(),
            json!({"type":"response.completed","response":{"status":"completed"}}),
        ];
        let result = events
            .into_iter()
            .try_for_each(|event| accumulator.apply_openai_responses(event, &stream))
            .and_then(|()| accumulator.finish(&stream));
        assert!(
            result.is_err(),
            "accepted inconsistent {conflict}: {result:?}"
        );
    }
}

#[test]
fn responses_authoritative_tools_cannot_appear_after_response_completed() {
    let call =
        json!({"type":"function_call","id":"fc","call_id":"c","name":"read","arguments":"{}"});
    for late in [
        json!({"type":"response.output_item.done","output_index":0,"item":call}),
        json!({"type":"response.output_item.added","output_index":0,"item":call}),
        json!({"type":"response.function_call_arguments.delta","output_index":0,"delta":"{}"}),
        json!({"type":"response.function_call_arguments.done","output_index":0,"arguments":"{}"}),
        json!({"type":"response.completed","response":{"status":"completed","output":[call]}}),
    ] {
        let (stream, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        accumulator
            .apply_openai_responses(
                json!({"type":"response.completed","response":{"status":"completed","output":[]}}),
                &stream,
            )
            .unwrap();
        let result = accumulator
            .apply_openai_responses(late.clone(), &stream)
            .and_then(|()| accumulator.finish(&stream));
        assert!(result.is_err(), "accepted late tool {late}: {result:?}");
        assert!(
            !std::iter::from_fn(|| rx.try_recv().ok()).any(|event| matches!(
                event,
                ModelStreamEvent::ToolCallStarted { .. }
                    | ModelStreamEvent::ToolCallCompleted { .. }
            ))
        );
    }
}

#[test]
fn responses_authoritative_tools_cannot_share_an_output_index_with_another_kind() {
    let tool = json!({"type":"function_call","id":"fc","call_id":"c","name":"read"});
    for other in [
        json!({"type":"message","id":"m","content":[{"type":"output_text","text":"done"}]}),
        json!({"type":"reasoning","id":"r","summary":[]}),
    ] {
        for tool_first in [true, false] {
            let (first, last) = if tool_first {
                (&tool, &other)
            } else {
                (&other, &tool)
            };
            let events = [
                json!({"type":"response.output_item.added","output_index":0,"item":first}),
                json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc","delta":"{}"}),
                json!({"type":"response.output_item.done","output_index":0,"item":last}),
                json!({"type":"response.completed","response":{"status":"completed"}}),
            ];
            let (stream, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let mut accumulator = StreamAccumulator::default();
            let result = events
                .into_iter()
                .try_for_each(|event| accumulator.apply_openai_responses(event, &stream))
                .and_then(|()| accumulator.finish(&stream));
            assert!(result.is_err(), "accepted crossed items: {result:?}");
            assert!(!std::iter::from_fn(|| rx.try_recv().ok())
                .any(|event| matches!(event, ModelStreamEvent::ToolCallCompleted { .. })));
        }
    }
}

#[test]
fn responses_authoritative_tools_do_not_complete_on_truncation_or_after_done_rewrites() {
    for tail in [
        json!({"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}),
        json!({"type":"response.function_call_arguments.delta","output_index":0,"delta":" "}),
        json!({"type":"response.function_call_arguments.done","output_index":0,"arguments":"{} "}),
    ] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let events = [
            json!({"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"c","name":"read"}}),
            json!({"type":"response.function_call_arguments.done","output_index":0,"arguments":"{}"}),
            tail.clone(),
        ];
        let result = events
            .into_iter()
            .try_for_each(|event| accumulator.apply_openai_responses(event, &stream))
            .and_then(|()| accumulator.finish(&stream));
        let error = result.unwrap_err();
        assert!(error.is::<ModelFailure>(), "untyped error: {error}");
        assert!(
            !std::iter::from_fn(|| rx.try_recv().ok())
                .any(|event| matches!(event, ModelStreamEvent::ToolCallCompleted { .. })),
            "{tail}"
        );
    }
}

#[test]
fn responses_authoritative_tools_keep_item_id_distinct_from_late_call_identity() {
    for call_at_end in [true, false] {
        let (stream, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        let mut item = json!({"type":"function_call","id":"fc_1","name":"read"});
        accumulator
            .apply_openai_responses(
                json!({"type":"response.output_item.added","output_index":0,"item":item}),
                &stream,
            )
            .unwrap();
        accumulator
            .apply_openai_responses(
                json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_1","delta":"{}"}),
                &stream,
            )
            .unwrap();
        if call_at_end {
            item["call_id"] = json!("call_1");
        }
        item["arguments"] = json!("{}");
        accumulator
            .apply_openai_responses(
                json!({"type":"response.completed","response":{"status":"completed","output":[item]}}),
                &stream,
            )
            .unwrap();
        let response = accumulator.finish(&stream).unwrap();
        let expected = if call_at_end { "call_1" } else { "fc_1" };
        assert_eq!(response.tool_calls[0].id, expected);
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert!(
            matches!(
                events.as_slice(),
                [
                    ModelStreamEvent::ToolCallStarted { id, .. },
                    ModelStreamEvent::ToolArgumentsDelta { delta, .. },
                    ModelStreamEvent::ToolCallCompleted { .. },
                ] if id == expected && delta == "{}"
            ),
            "{events:?}"
        );
    }
}

#[test]
fn responses_authoritative_tools_keep_normal_previews_immediate() {
    let mut accumulator = StreamAccumulator::default();
    let (stream, mut rx) = tokio::sync::mpsc::unbounded_channel();
    accumulator.apply_openai_responses(
        json!({"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc","call_id":"call","name":"read"}}),
        &stream,
    ).unwrap();
    assert!(matches!(
        rx.try_recv().unwrap(),
        ModelStreamEvent::ToolCallStarted { index: 1, id, name } if id == "call" && name == "read"
    ));
    accumulator.apply_openai_responses(
        json!({"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc","delta":"{"}),
        &stream,
    ).unwrap();
    assert!(matches!(
        rx.try_recv().unwrap(),
        ModelStreamEvent::ToolArgumentsDelta { index: 1, delta } if delta == "{"
    ));
}

#[test]
fn responses_authoritative_tools_reject_unfinished_items_even_inside_completed_json() {
    let call = json!({"type":"function_call","call_id":"call","name":"read","arguments":"{}","status":"incomplete"});
    let actual = parse_openai_responses_response(json!({"status":"completed","output":[call]}));
    assert!(actual.is_err(), "{actual:?}");

    let (stream, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({"type":"response.output_item.done","output_index":0,"item":call}),
        json!({"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[call]}}),
    ] {
        accumulator.apply_openai_responses(event, &stream).unwrap();
    }
    let error = accumulator.finish(&stream).unwrap_err();
    assert_eq!(
        error.downcast_ref::<ModelFailure>().unwrap().kind,
        ModelFailureKind::OutputLimit
    );
    assert!(!std::iter::from_fn(|| rx.try_recv().ok())
        .any(|event| matches!(event, ModelStreamEvent::ToolCallCompleted { .. })));
}

#[test]
fn responses_authoritative_text_preserves_unindexed_compatibility_and_equal_text() {
    for prefix in ["\"准备完成。", "\"准备完成。\""] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        accumulator
            .apply_openai_responses(
                json!({"type":"response.output_text.delta", "delta":prefix}),
                &stream,
            )
            .unwrap();
        let completed = json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"output_text", "text":"\"准备完成。\""}]}]}});
        accumulator
            .apply_openai_responses(completed.clone(), &stream)
            .unwrap();
        accumulator
            .apply_openai_responses(completed, &stream)
            .unwrap();
        let response = accumulator.finish(&stream).unwrap();
        let deltas = std::iter::from_fn(|| receiver.try_recv().ok())
            .filter_map(|event| match event {
                ModelStreamEvent::TextDelta { text } => Some(text),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(deltas.concat(), "\"准备完成。\"");
        assert_eq!(response.content, deltas.concat());
        assert_eq!(deltas.len(), if prefix.ends_with('"') { 1 } else { 2 });
    }
}

#[test]
fn responses_authoritative_text_never_guesses_zero_for_unindexed_done() {
    let complete = "\"准备完成。\"";
    let prefix = "\"准备完成。";
    for terminal_source in ["text", "item"] {
        for complete_snapshot in [false, true] {
            let mut accumulator = StreamAccumulator::default();
            let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
            accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":2, "content_index":0, "delta":prefix}), &stream).unwrap();
            let message =
                json!({"type":"message", "content":[{"type":"output_text", "text":complete}]});
            accumulator
                .apply_openai_responses(
                    if terminal_source == "text" {
                        json!({"type":"response.output_text.done", "text":complete})
                    } else {
                        json!({"type":"response.output_item.done", "item":message})
                    },
                    &stream,
                )
                .unwrap();
            accumulator.apply_openai_responses(if complete_snapshot {
                json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"reasoning"},{"type":"reasoning"},message]}})
            } else {
                json!({"type":"response.completed", "response":{"status":"completed"}})
            }, &stream).unwrap();
            let response = accumulator.finish(&stream).unwrap();
            assert_eq!(response.content, complete);
            assert_eq!(
                std::iter::from_fn(|| receiver.try_recv().ok())
                    .filter_map(|event| match event {
                        ModelStreamEvent::TextDelta { text } => Some(text),
                        _ => None,
                    })
                    .collect::<String>(),
                complete
            );
        }
    }

    // Even the delta can omit its index: a real later done item fixes the
    // unique identity to message 1, not to the preceding reasoning item 0.
    let mut accumulator = StreamAccumulator::default();
    let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
    accumulator
        .apply_openai_responses(
            json!({"type":"response.output_text.delta", "delta":prefix}),
            &stream,
        )
        .unwrap();
    accumulator
        .apply_openai_responses(
            json!({"type":"response.output_text.done", "text":complete}),
            &stream,
        )
        .unwrap();
    let message = json!({"type":"message", "content":[{"type":"output_text", "text":complete}]});
    accumulator
        .apply_openai_responses(
            json!({"type":"response.output_item.done", "output_index":1, "item":message}),
            &stream,
        )
        .unwrap();
    accumulator.apply_openai_responses(json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"reasoning"},message]}}), &stream).unwrap();
    assert_eq!(accumulator.finish(&stream).unwrap().content, complete);
}

#[test]
fn responses_authoritative_text_preserves_half_index_constraints() {
    for (constraint, compatible) in [
        (json!({"output_index":2}), true),
        (json!({"output_index":1}), false),
        (json!({"content_index":1}), true),
        (json!({"content_index":0}), false),
    ] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":2, "content_index":1, "delta":"abc"}), &stream).unwrap();
        let mut done = constraint;
        done["type"] = json!("response.output_text.done");
        done["text"] = json!("abcd");
        accumulator.apply_openai_responses(done, &stream).unwrap();
        let terminal = accumulator.apply_openai_responses(
            json!({"type":"response.completed", "response":{"status":"completed"}}),
            &stream,
        );
        if compatible {
            terminal.unwrap();
            assert_eq!(accumulator.finish(&stream).unwrap().content, "abcd");
            assert_eq!(
                std::iter::from_fn(|| receiver.try_recv().ok())
                    .filter_map(|event| match event {
                        ModelStreamEvent::TextDelta { text } => Some(text),
                        _ => None,
                    })
                    .collect::<String>(),
                "abcd"
            );
        } else {
            assert!(
                terminal.is_err(),
                "a provided half index cannot be discarded"
            );
            assert_eq!(accumulator.content, "abc");
        }
    }
    // A provided coordinate can disambiguate several real known parts;
    // completely unindexed terminals still cannot choose among them.
    for (second_part, constraint) in [
        ((3, 0), json!({"output_index":2})),
        ((2, 1), json!({"content_index":0})),
    ] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
        accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":2, "content_index":0, "delta":"first"}), &stream).unwrap();
        accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":second_part.0, "content_index":second_part.1, "delta":"second"}), &stream).unwrap();
        let mut done = constraint;
        done["type"] = json!("response.output_text.done");
        done["text"] = json!("first");
        accumulator.apply_openai_responses(done, &stream).unwrap();
        accumulator
            .apply_openai_responses(
                json!({"type":"response.completed", "response":{"status":"completed"}}),
                &stream,
            )
            .unwrap();
        assert_eq!(accumulator.finish(&stream).unwrap().content, "firstsecond");
    }
}

#[test]
fn responses_authoritative_text_preserves_unindexed_item_content_offset() {
    for (content_index, compatible) in [(0, false), (1, true)] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
        accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":2, "content_index":content_index, "delta":"abc"}), &stream).unwrap();
        accumulator.apply_openai_responses(json!({"type":"response.output_item.done", "item":{"type":"message", "content":[{"type":"non_text"},{"type":"output_text", "text":"abcd"}]}}), &stream).unwrap();
        let terminal = accumulator.apply_openai_responses(
            json!({"type":"response.completed", "response":{"status":"completed"}}),
            &stream,
        );
        if compatible {
            terminal.unwrap();
            assert_eq!(accumulator.finish(&stream).unwrap().content, "abcd");
        } else {
            assert!(
                terminal.is_err(),
                "filtered text retains its real content array index"
            );
            assert_eq!(accumulator.content, "abc");
        }
    }
}

#[test]
fn responses_authoritative_text_duplicate_done_never_discards_known_indices() {
    let mut accumulator = StreamAccumulator::default();
    let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
    accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":2, "content_index":0, "delta":"abc"}), &stream).unwrap();
    accumulator
        .apply_openai_responses(
            json!({"type":"response.output_text.done", "output_index":1, "text":"abcd"}),
            &stream,
        )
        .unwrap();
    accumulator
        .apply_openai_responses(
            json!({"type":"response.output_text.done", "text":"abcd"}),
            &stream,
        )
        .unwrap();
    assert!(accumulator
        .apply_openai_responses(
            json!({"type":"response.completed", "response":{"status":"completed"}}),
            &stream
        )
        .is_err());
    assert_eq!(accumulator.content, "abc");
    for (first, conflicting) in [
        (json!({"output_index":2}), json!({"output_index":1})),
        (json!({"content_index":1}), json!({"content_index":0})),
    ] {
        let mut accumulator = StreamAccumulator::default();
        let done = |mut constraint: Value| {
            constraint["type"] = json!("response.output_text.done");
            constraint["text"] = json!("same");
            constraint
        };
        accumulator
            .apply_openai_responses(done(first), &stream)
            .unwrap();
        assert!(accumulator
            .apply_openai_responses(done(conflicting), &stream)
            .is_err());
    }
}

#[test]
fn responses_authoritative_text_rejects_ambiguous_unindexed_done() {
    for indices in [vec![], vec![1, 2]] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
        for index in indices {
            accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":index, "content_index":0, "delta":"same"}), &stream).unwrap();
        }
        accumulator
            .apply_openai_responses(
                json!({"type":"response.output_text.done", "text":"same"}),
                &stream,
            )
            .unwrap();
        let error = accumulator
            .apply_openai_responses(
                json!({"type":"response.completed", "response":{"status":"completed"}}),
                &stream,
            )
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("no unique known output/content part"));
    }
}

#[test]
fn responses_authoritative_text_rejects_rewrites_truncation_and_conflicting_terminals() {
    for (prefix, final_text) in [("abc", "abd"), ("abcd", "abc")] {
        let mut accumulator = StreamAccumulator::default();
        let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
        accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":0, "content_index":0, "delta":prefix}), &stream).unwrap();
        let error = accumulator.apply_openai_responses(json!({"type":"response.output_text.done", "output_index":0, "content_index":0, "text":final_text}), &stream).unwrap_err();
        assert!(error.to_string().contains("rewrites or truncates"));
        assert_eq!(accumulator.content, prefix);
    }
    let mut accumulator = StreamAccumulator::default();
    let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
    accumulator.apply_openai_responses(json!({"type":"response.output_text.done", "output_index":0, "content_index":0, "text":"first"}), &stream).unwrap();
    let error = accumulator.apply_openai_responses(json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"output_text", "text":"different"}]}]}}), &stream).unwrap_err();
    assert!(error.to_string().contains("terminals disagree"));

    for output in [json!([]), json!([{"type":"message", "content":[]}])] {
        let mut accumulator = StreamAccumulator::default();
        accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":0, "content_index":0, "delta":"first"}), &stream).unwrap();
        let error = accumulator.apply_openai_responses(json!({"type":"response.completed", "response":{"status":"completed", "output":output}}), &stream).unwrap_err();
        assert!(error.to_string().contains("omits an already streamed"));
        assert_eq!(accumulator.content, "first");
    }

    // A prefix in the middle of an earlier message cannot be completed
    // after a later message has already been published. Never insert or
    // reorder visible bytes to make it look like a valid stream.
    let mut accumulator = StreamAccumulator::default();
    accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":0, "content_index":0, "delta":"first"}), &stream).unwrap();
    accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":1, "content_index":0, "delta":"second"}), &stream).unwrap();
    let error = accumulator.apply_openai_responses(json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"output_text", "text":"first!"}]},{"type":"message", "content":[{"type":"output_text", "text":"second"}]}]}}), &stream).unwrap_err();
    assert!(error.to_string().contains("already streamed response"));
    assert_eq!(accumulator.content, "firstsecond");
}

#[test]
fn responses_authoritative_text_does_not_repair_malformed_json_or_terminal_failures() {
    let malformed = "\"准备完成。";
    let mut accumulator = StreamAccumulator::default();
    let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
    accumulator.apply_openai_responses(json!({"type":"response.output_text.delta", "output_index":0, "content_index":0, "delta":malformed}), &stream).unwrap();
    accumulator.apply_openai_responses(json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"output_text", "text":malformed}]}]}}), &stream).unwrap();
    let response = accumulator.finish(&stream).unwrap();
    assert_eq!(response.content, malformed);
    let result = crate::sexpr_eval::decode_infer_result(
        crate::sexpr_eval::InferResultKind::Json {
            ty: crate::yao::Type::String,
            definitions: BTreeMap::new(),
            span: crate::yao::SourceSpan::empty(crate::yao::SourceLocation::start()),
        },
        json!(response.content),
    );
    assert!(result.unwrap_err().contains("EOF while parsing a string"));

    let mut accumulator = StreamAccumulator::default();
    let refusal = accumulator.apply_openai_responses(json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"refusal", "refusal":"Cannot comply"}]}]}}), &stream).unwrap_err();
    assert!(refusal
        .downcast_ref::<ModelFailure>()
        .is_some_and(|failure| failure.kind == ModelFailureKind::SafetyRefusal));

    let mut accumulator = StreamAccumulator::default();
    accumulator.apply_openai_responses(json!({"type":"response.incomplete", "response":{"status":"incomplete", "incomplete_details":{"reason":"max_output_tokens"}, "output":[{"type":"message", "content":[{"type":"output_text", "text":malformed}]}]}}), &stream).unwrap();
    assert_eq!(accumulator.content, malformed);
    assert!(accumulator.finish(&stream).is_err());
}

#[tokio::test]
async fn responses_authoritative_text_replays_real_protocol_sse_without_paid_model() {
    let app = Router::new().route("/responses", post(|| async {
        let frames = [
            json!({"type":"response.output_text.delta", "output_index":0, "content_index":0, "delta":"\"准备完成。"}),
            json!({"type":"response.output_text.done", "output_index":0, "content_index":0, "text":"\"准备完成。\""}),
            json!({"type":"response.output_item.done", "output_index":0, "item":{"type":"message", "content":[{"type":"output_text", "text":"\"准备完成。\""}]}}),
            json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"output_text", "text":"\"准备完成。\""}]}], "usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}),
        ];
        AxumResponse::builder().header("content-type", "text/event-stream").body(Body::from(frames.iter().map(|frame| format!("data: {frame}\n\n")).collect::<String>())).unwrap()
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "isolated-replay".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let response = client
        .create_completion_measured_stream(
            vec![Message {
                role: "user".to_string(),
                content: "synthetic replay".to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            Vec::new(),
            None,
            stream,
        )
        .await
        .unwrap();
    assert_eq!(response.content, "\"准备完成。\"");
    let events = std::iter::from_fn(|| receiver.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(events.first(), Some(&ModelStreamEvent::Started));
    assert_eq!(events.last(), Some(&ModelStreamEvent::Completed));
    assert_eq!(
        events
            .iter()
            .filter_map(|event| match event {
                ModelStreamEvent::TextDelta { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>(),
        response.content
    );
    assert!(events
        .iter()
        .any(|event| matches!(event, ModelStreamEvent::Usage { .. })));
}

#[test]
fn responses_usage_preserves_cache_reads_and_cache_writes() {
    let mut accumulator = StreamAccumulator::default();
    let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
    accumulator.apply_openai_responses_usage(
        &json!({
            "input_tokens": 100,
            "input_tokens_details": {
                "cached_tokens": 70,
                "cache_write_tokens": 20
            },
            "output_tokens": 5,
            "total_tokens": 105
        }),
        &stream,
    );

    assert_eq!(accumulator.usage.input_tokens, Some(100));
    assert_eq!(accumulator.usage.uncached_input_tokens, Some(10));
    assert_eq!(accumulator.usage.cached_input_tokens, Some(70));
    assert_eq!(accumulator.usage.cache_write_input_tokens, Some(20));
    assert_eq!(accumulator.usage.output_tokens, Some(5));
}

#[test]
fn codex_request_matches_subscription_backend_contract() {
    let request = json!({
        "model": "codex-model-alpha",
        "input": [
            {"role": "system", "content": "system"},
            {"role": "user", "content": [
                {
                    "type": "input_text",
                    "text": "hello",
                    "prompt_cache_breakpoint": {"mode": "explicit"}
                }
            ]}
        ],
        "tools": [{"type": "function", "name": "probe"}],
        "max_output_tokens": 64,
        "temperature": 0.5,
        "truncation": "auto",
        "prompt_cache_options": {"mode": "explicit", "ttl": "30m"},
        "user": "unsupported"
    });

    let adapted = adapt_codex_request(request);

    assert_eq!(adapted.get("store"), Some(&Value::Bool(false)));
    assert_eq!(
        adapted.get("include"),
        Some(&json!(["reasoning.encrypted_content"]))
    );
    assert_eq!(adapted.get("parallel_tool_calls"), Some(&Value::Bool(true)));
    assert_eq!(adapted.get("instructions"), Some(&json!("")));
    assert_eq!(adapted.pointer("/input/0/role"), Some(&json!("developer")));
    assert_eq!(
        adapted.pointer("/input/1/content/0/text"),
        Some(&json!("hello"))
    );
    assert!(adapted
        .pointer("/input/1/content/0/prompt_cache_breakpoint")
        .is_none());
    for rejected in [
        "max_output_tokens",
        "temperature",
        "truncation",
        "prompt_cache_options",
        "user",
    ] {
        assert!(adapted.get(rejected).is_none(), "field={rejected}");
    }
}

#[test]
fn codex_subscription_uses_the_final_cache_key_for_session_affinity_only() {
    let endpoint = crate::provider::auth::CODEX_SUBSCRIPTION_ENDPOINT;
    let build = |base: &str, adapter: &str, key: Option<&str>, configured: Option<&str>| {
        let mut config = ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: base.to_owned(),
            ..ProviderConfig::default()
        };
        if let Some(value) = configured {
            config.headers.insert("session-id".into(), value.to_owned());
        }
        let client = ProtocolClient::new_with_adapter(
            &config,
            adapter,
            "model".into(),
            None,
            &LlmConfig::default(),
        )
        .unwrap();
        let mut body = json!({"model":"model", "input":[]});
        if let Some(value) = key {
            body["prompt_cache_key"] = json!(value);
        }
        let body = client.adapt_request("model", body, &[]);
        let request = client
            .authorize_request(
                ModelProtocol::OpenaiResponses,
                client.http.post(format!("{base}/responses")),
                &body,
            )
            .build()
            .unwrap();
        request
            .headers()
            .get_all("session-id")
            .iter()
            .map(|value| value.to_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let codex = "openai-codex";
    let key = Some("morphz-v3-first");
    assert_eq!(build(endpoint, codex, key, None), ["morphz-v3-first"]);
    assert_eq!(
        build(
            &format!("{endpoint}/"),
            codex,
            Some("morphz-v3-other"),
            None
        ),
        ["morphz-v3-other"]
    );
    assert_eq!(
        build(endpoint, codex, key, Some("configured")),
        ["configured"]
    );
    assert!(build(endpoint, codex, None, None).is_empty());
    assert!(build(endpoint, codex, Some("bad\r\nkey"), None).is_empty());
    assert!(build(endpoint, "openai-compatible", key, None).is_empty());
    assert!(build("https://proxy.invalid/v1", codex, key, None).is_empty());
}

#[test]
fn codex_catalog_default_supports_astra_6_3_discovery() {
    // With the same OAuth account, 0.177.0 omitted gpt-6.3-astra while
    // 0.177.1 included it. Only guard the default, not an operator override.
    let default = crate::provider::catalog_and_credentials::CODEX_CLIENT_VERSION;
    assert!(semver::Version::parse(default).unwrap() >= semver::Version::new(0, 177, 1));
}

#[tokio::test]
async fn codex_catalog_uses_client_version_and_slug_ids() {
    let app =
        Router::new().route(
            "/models",
            get(
                |axum::extract::Query(query): axum::extract::Query<
                    BTreeMap<String, String>,
                >| async move {
                    let expected_version = codex_client_version();
                    assert_eq!(
                        query.get("client_version").map(String::as_str),
                        Some(expected_version.as_str())
                    );
                    Json(json!({
                        "models": [
                            {"slug": "codex-model-alpha", "context_window": 200000},
                            {"slug": "codex-review-model", "context_window": 120000},
                            {"slug": "codex-model-alpha", "context_window": 200000},
                            {"slug": "codex-model-beta", "context_window": 80000}
                        ]
                    }))
                },
            ),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "openai-codex",
        String::new(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    let catalog = client.list_model_catalog().await.unwrap();
    assert_eq!(
        catalog
            .iter()
            .map(|model| model.id.as_str())
            .collect::<Vec<_>>(),
        [
            "codex-model-alpha",
            "codex-review-model",
            "codex-model-beta"
        ]
    );
    assert_eq!(catalog[0].profile.context_window_tokens, Some(200_000));
    assert_eq!(catalog[0].profile.max_input_tokens, None);
    assert_eq!(catalog[0].profile.max_output_tokens, None);
}

#[tokio::test]
async fn model_catalog_copies_only_explicit_capacity_fields() {
    let app = Router::new().route(
        "/models",
        get(|| async {
            Json(json!({
                "data": [
                    {"id": "model-with-context", "context_length": 262144},
                    {
                        "id": "model-with-explicit-limits",
                        "max_input_tokens": 120000,
                        "max_output_tokens": 8000
                    },
                    {"id": "model-without-capacity"}
                ]
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "openai-compatible",
        String::new(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    let catalog = client.list_model_catalog().await.unwrap();
    assert_eq!(catalog[0].id, "model-with-context");
    assert_eq!(catalog[0].profile.context_window_tokens, Some(262_144));
    assert_eq!(catalog[0].profile.max_input_tokens, None);
    assert_eq!(catalog[0].profile.max_output_tokens, None);
    assert_eq!(catalog[1].id, "model-with-explicit-limits");
    assert_eq!(catalog[1].profile.context_window_tokens, None);
    assert_eq!(catalog[1].profile.max_input_tokens, Some(120_000));
    assert_eq!(catalog[1].profile.max_output_tokens, Some(8_000));
    assert_eq!(catalog[2].id, "model-without-capacity");
    assert_eq!(catalog[2].profile, ProviderModelConfig::default());
}

#[test]
fn physical_output_budget_is_serialized_per_model_without_changing_unknown_models() {
    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::OpenaiResponses,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let provider = ProviderConfig {
            protocol,
            models: BTreeMap::from([(
                "configured".into(),
                ProviderModelConfig {
                    max_output_tokens: Some(131_072),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        };
        for explicit in [None, Some(32_768)] {
            let client = ProtocolClient::new(
                &provider,
                "configured".into(),
                None,
                &LlmConfig {
                    max_output_tokens: explicit,
                    ..Default::default()
                },
            )
            .unwrap();
            let body = client.request_for_model("configured", &[], &[]);
            let value = match protocol {
                ModelProtocol::OpenaiChat => &body["max_completion_tokens"],
                ModelProtocol::OpenaiResponses => &body["max_output_tokens"],
                ModelProtocol::AnthropicMessages => &body["max_tokens"],
                ModelProtocol::GeminiContent => &body["generationConfig"]["maxOutputTokens"],
            };
            assert_eq!(value, &json!(explicit.unwrap_or(131_072)));
            if protocol == ModelProtocol::OpenaiResponses && explicit.is_none() {
                assert!(client
                    .request_for_model("unknown", &[], &[])
                    .get("max_output_tokens")
                    .is_none());
            }
        }
    }
}

#[test]
fn physical_output_budget_rejects_an_impossible_window_before_counting_or_transport() {
    let provider = ProviderConfig {
        models: BTreeMap::from([(
            "configured".into(),
            ProviderModelConfig {
                context_window_tokens: Some(32_768),
                max_output_tokens: Some(32_768),
                ..Default::default()
            },
        )]),
        ..Default::default()
    };
    let client =
        ProtocolClient::new(&provider, "configured".into(), None, &LlmConfig::default()).unwrap();
    let error = client
        .prepare_prompt_cache_messages("configured", Vec::new(), &[], None, false)
        .unwrap_err();
    assert!(error.to_string().contains("leaves no input capacity"));
}

#[tokio::test]
async fn codex_health_probe_uses_required_streaming_request() {
    let app = Router::new().route(
        "/responses",
        post(|headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
            assert_eq!(body.get("model"), Some(&json!("codex-model-alpha")));
            assert_eq!(body.get("stream"), Some(&Value::Bool(true)));
            assert_eq!(body.get("store"), Some(&Value::Bool(false)));
            assert_eq!(
                body.get("include"),
                Some(&json!(["reasoning.encrypted_content"]))
            );
            assert_eq!(
                headers
                    .get("x-codex-routing-hint")
                    .and_then(|value| value.to_str().ok()),
                Some("model=codex-model-alpha")
            );
            assert!(body.get("max_output_tokens").is_none());
            sse(
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"MORPHZ_OK\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{}}}\n\n",
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "openai-codex",
        "codex-model-alpha".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    client.probe_health().await.unwrap();
}

#[tokio::test]
async fn claude_subscription_probe_uses_agent_request_class_without_context() {
    let app = Router::new().route(
        "/messages",
        post(
            |headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(body.get("model"), Some(&json!("claude-sonnet-test")));
                assert_eq!(body.get("max_tokens"), Some(&json!(64)));
                assert_eq!(body.get("tools"), None);
                assert!(body
                    .pointer("/system/0/text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| text
                        .starts_with("x-anthropic-billing-header: cc_version=2.1.321.")
                        && text.contains("cch=")
                        && !text.contains("cch=00000;")));
                assert_eq!(
                    body.pointer("/system/1/text").and_then(Value::as_str),
                    Some("You are Claude Code, Anthropic's official CLI for Claude.")
                );
                assert_eq!(
                    body.pointer("/messages/0/content/1/text")
                        .and_then(Value::as_str),
                    Some("Reply with the plain text MORPHZ_OK.")
                );
                assert!(headers
                    .get("anthropic-beta")
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| {
                        value.contains("oauth-2025-04-20")
                            && value.contains("tool-provenance-2026-10-26")
                            && value.contains("thinking-token-count-2026-05-13")
                            && !value.contains("mid-conversation-system-2026-04-07")
                            && !value.contains("advanced-tool-use-2025-11-20")
                    }));
                assert_eq!(
                    headers
                        .get("x-claude-code-request-class")
                        .and_then(|value| value.to_str().ok()),
                    Some("main")
                );
                assert!(headers.get("x-claude-code-prompt-id").is_some());
                assert_eq!(
                    headers
                        .get("x-claude-code-sandy-plover")
                        .and_then(|value| value.to_str().ok()),
                    Some("[]")
                );
                assert!(headers.get("x-claude-code-session-id").is_some());
                assert!(headers.get("x-client-request-id").is_some());
                Json(json!({
                    "id": "msg-health",
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "MORPHZ_OK"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 8, "output_tokens": 2}
                }))
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            base_url: format!("http://{address}"),
            headers: BTreeMap::from([
                (
                    "user-agent".to_string(),
                    "claude-cli/2.1.321 (external, cli)".to_string(),
                ),
                (
                    "x-stainless-package-version".to_string(),
                    "0.128.0".to_string(),
                ),
            ]),
            ..ProviderConfig::default()
        },
        "claude-code",
        "claude-sonnet-test".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    client.probe_health().await.unwrap();
}

#[tokio::test]
async fn claude_subscription_stream_uses_mcp_alias_and_restores_runtime_tool_name() {
    let app = Router::new().route(
        "/messages",
        post(|headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
            let upstream_name = body["tools"][0]["name"].as_str().unwrap().to_string();
            assert!(upstream_name.starts_with("mcp__"));
            assert_ne!(upstream_name, "read");
            assert!(headers
                .get("anthropic-beta")
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| {
                    value.contains("tool-provenance-2026-10-26")
                        && value.contains("thinking-token-count-2026-05-13")
                        && !value.contains("advanced-tool-use-2025-11-20")
                }));
            let body = format!(
                concat!(
                    "event: message_start\ndata: {{\"type\":\"message_start\",\"message\":{{\"usage\":{{\"input_tokens\":4}}}}}}\n\n",
                    "event: content_block_start\ndata: {{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{{\"type\":\"tool_use\",\"id\":\"c1\",\"name\":{0:?},\"input\":{{}}}}}}\n\n",
                    "event: content_block_delta\ndata: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"input_json_delta\",\"partial_json\":\"{{\\\"path\\\":\\\"README.md\\\"}}\"}}}}\n\n",
                    "event: content_block_stop\ndata: {{\"type\":\"content_block_stop\",\"index\":0}}\n\n",
                    "event: message_delta\ndata: {{\"type\":\"message_delta\",\"delta\":{{\"stop_reason\":\"tool_use\"}},\"usage\":{{\"output_tokens\":4}}}}\n\n",
                    "event: message_stop\ndata: {{\"type\":\"message_stop\"}}\n\n"
                ),
                upstream_name
            );
            AxumResponse::builder()
                .header("content-type", "text/event-stream")
                .body(Body::from(body))
                .unwrap()
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new_with_adapter_and_context(
        &ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "claude-code",
        "claude-opus-5".to_string(),
        None,
        &LlmConfig::default(),
        BTreeMap::from([
            ("device_id".to_string(), "a".repeat(64)),
            (
                "account_uuid".to_string(),
                "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string(),
            ),
            ("session_id".to_string(), "session-1".to_string()),
        ]),
    )
    .unwrap();
    let tool = ToolDefinition {
        name: "read".to_string(),
        description: "Read a file".to_string(),
        parameters: json!({"type": "object"}),
    };
    let (stream, mut events) = tokio::sync::mpsc::unbounded_channel();
    let response = client
        .create_completion_measured_stream(
            vec![Message {
                role: "user".to_string(),
                content: "Read README.md".to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            vec![tool],
            None,
            stream,
        )
        .await
        .unwrap();

    assert_eq!(response.tool_calls[0].func_name, "read");
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
        matches!(event, ModelStreamEvent::ToolCallStarted { name, .. } if name == "read")
    }));
}

#[tokio::test]
async fn health_probe_accepts_schema_valid_length_limited_chat_response() {
    let app = Router::new().route(
        "/chat/completions",
        post(|| async {
            Json(json!({
                "choices": [{
                    "finish_reason": "length",
                    "message": {"content": ""}
                }]
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "chat-model-alpha".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    client.probe_health().await.unwrap();
}

#[tokio::test]
async fn setup_model_discovery_uses_ephemeral_api_key_without_catalog_state() {
    let app = Router::new().route(
        "/models",
        get(|headers: axum::http::HeaderMap| async move {
            assert_eq!(
                headers
                    .get("authorization")
                    .and_then(|value| value.to_str().ok()),
                Some("Bearer setup-secret")
            );
            Json(json!({"data":[{"id":"model-b"},{"id":"model-a"}]}))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let models = discover_protocol_models(
        ModelProtocol::OpenaiChat,
        &format!("http://{address}"),
        "setup-secret",
    )
    .await
    .unwrap();
    assert_eq!(
        models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["model-a", "model-b"]
    );
}

#[tokio::test]
async fn all_protocol_streams_normalize_text_tools_and_lifecycle() {
    let app = Router::new()
        .route(
            "/chat/completions",
            post(|| async {
                sse(concat!(
                    "data: {\"choices\":[{\"delta\":{\"content\":\"hel\"}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"lo\",\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"reply\",\"arguments\":\"{\\\"text\\\":\"}}]}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"done\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                    "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4,\"total_tokens\":14}}\n\n",
                    "data: [DONE]\n\n"
                ))
            }),
        )
        .route(
            "/responses",
            post(|| async {
                sse(concat!(
                    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"summary\"}\n\n",
                    "data: {\"type\":\"response.reasoning_summary_text.done\"}\n\n",
                    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n",
                    "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"c1\",\"name\":\"reply\"}}\n\n",
                    "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\\\"text\\\":\\\"done\\\"}\"}\n\n",
                    "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":1}\n\n",
                    "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":4,\"total_tokens\":14}}}\n\n"
                ))
            }),
        )
        .route(
            "/messages",
            post(|| async {
                sse(concat!(
                    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":4,\"cache_creation_input_tokens\":2,\"cache_read_input_tokens\":4}}}\n\n",
                    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\n",
                    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"c1\",\"name\":\"reply\",\"input\":{}}}\n\n",
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"text\\\":\\\"done\\\"}\"}}\n\n",
                    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
                    "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":4}}\n\n",
                    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                ))
            }),
        )
        .route(
            "/models/test-model:streamGenerateContent",
            post(|| async {
                sse(concat!(
                    "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hello\"}]}}]}\n\n",
                    "data: {\"candidates\":[{\"finishReason\":\"STOP\",\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"reply\",\"args\":{\"text\":\"done\"}}}]}}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":4,\"totalTokenCount\":14}}\n\n"
                ))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let base_url = format!("http://{address}");
    let prompt = vec![Message {
        role: "user".to_string(),
        content: "hello".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }];

    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::OpenaiResponses,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let client = ProtocolClient::new(
            &ProviderConfig {
                protocol,
                base_url: base_url.clone(),
                ..ProviderConfig::default()
            },
            "test-model".to_string(),
            None,
            &LlmConfig::default(),
        )
        .unwrap();
        let scope = format!("calibration-{protocol:?}");
        let initial_measurement = client
            .count_prompt_tokens(&scope, &prompt, &[])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            initial_measurement.accuracy,
            PromptTokenAccuracy::HeuristicEstimate
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let response = client
            .create_completion_measured_stream(
                prompt.clone(),
                Vec::new(),
                Some(initial_measurement),
                tx,
            )
            .await
            .unwrap();
        assert_eq!(response.content, "hello", "protocol={protocol:?}");
        assert_eq!(response.tool_calls.len(), 1, "protocol={protocol:?}");
        assert_eq!(response.tool_calls[0].func_name, "reply");
        assert_eq!(response.tool_calls[0].arguments, "{\"text\":\"done\"}");
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert_eq!(events.first(), Some(&ModelStreamEvent::Started));
        assert_eq!(events.last(), Some(&ModelStreamEvent::Completed));
        assert!(events.iter().any(|event| matches!(
            event,
            ModelStreamEvent::ToolArgumentsDelta { delta, .. } if delta.contains("done")
        )));
        let mut normalized_usage = ModelUsage::default();
        for event in &events {
            if let ModelStreamEvent::Usage { usage } = event {
                normalized_usage.merge_from(usage);
            }
        }
        assert_eq!(
            normalized_usage.input_tokens,
            Some(10),
            "protocol={protocol:?}"
        );
        assert_eq!(
            normalized_usage.output_tokens,
            Some(4),
            "protocol={protocol:?}"
        );
        assert_eq!(
            normalized_usage.total_tokens,
            Some(14),
            "protocol={protocol:?}"
        );
        assert!(!normalized_usage.raw.is_empty(), "protocol={protocol:?}");
        let reasoning_summaries = events
            .iter()
            .filter_map(|event| match event {
                ModelStreamEvent::ReasoningSummaryDelta { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        if protocol == ModelProtocol::OpenaiResponses {
            assert_eq!(reasoning_summaries, ["summary"]);
        } else {
            assert!(reasoning_summaries.is_empty(), "protocol={protocol:?}");
        }

        let calibrated = client
            .count_prompt_tokens(&scope, &prompt, &[])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(calibrated.tokens, 10, "protocol={protocol:?}");
        assert_eq!(
            calibrated.accuracy,
            PromptTokenAccuracy::UsageCalibratedEstimate,
            "protocol={protocol:?}"
        );
        assert!(calibrated.source.ends_with("+usage-calibration"));

        let mut expanded_prompt = prompt.clone();
        expanded_prompt[0]
            .content
            .push_str(" with enough additional context to grow the local estimate");
        let expanded = client
            .count_prompt_tokens(&scope, &expanded_prompt, &[])
            .await
            .unwrap()
            .unwrap();
        let estimated_growth = signed_token_delta(
            expanded.base_estimate_tokens,
            calibrated.base_estimate_tokens,
        );
        assert_eq!(
            expanded.tokens,
            apply_signed_token_delta(10, estimated_growth),
            "protocol={protocol:?}"
        );
    }
}

#[tokio::test]
async fn responses_reasoning_only_completion_is_typed_and_preserves_native_continuation() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                sse(concat!(
                    "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"reasoning-1\"}}\n\n",
                    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"still reasoning\"}\n\n",
                    "data: {\"type\":\"response.reasoning_summary_text.done\"}\n\n",
                    "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"reasoning-1\",\"encrypted_content\":\"opaque-state\"}}\n\n",
                    "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":4096,\"total_tokens\":4106}}}\n\n"
                ))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "glm-5.3".to_string(),
        None,
        &LlmConfig {
            max_retries: 5,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let (stream, mut events) = tokio::sync::mpsc::unbounded_channel();
    let error = client
        .create_completion_measured_stream(
            vec![Message {
                role: "user".to_string(),
                content: "continue".to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            Vec::new(),
            None,
            stream,
        )
        .await
        .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::EmptyResponse);
    assert!(!failure.kind.uses_provider_recovery());
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    let events = std::iter::from_fn(|| events.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::ProviderContinuation {
            continuation: ProviderContinuation::OpenaiResponses { reasoning_items }
        } if reasoning_items.iter().any(|item| {
            item["id"] == "reasoning-1" && item["encrypted_content"] == "opaque-state"
        })
    )));
}

#[test]
fn chat_length_is_a_drained_output_boundary_not_a_provider_failure() {
    for (reasoning, content, tool) in [
        ("private reasoning", "", false),
        ("", "public prefix", false),
        ("private reasoning", "public prefix", true),
        ("", "", true),
        ("", "", false),
    ] {
        let (stream, mut events) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        let mut delta = json!({"reasoning_content": reasoning, "content": content});
        if tool {
            delta["tool_calls"] = json!([{"index":0,"id":"truncated","function":{"name":"write","arguments":"{\"path\":"}}]);
        }
        accumulator
            .apply_openai_chat(
                json!({"choices":[{"delta":delta,"finish_reason":"length"}]}),
                &stream,
            )
            .unwrap();
        accumulator.apply_openai_chat(json!({"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":8192,"completion_tokens_details":{"reasoning_tokens":7889}}}), &stream).unwrap();
        let error = accumulator.finish(&stream).unwrap_err();
        let failure = error.downcast_ref::<ModelFailure>().unwrap();
        assert_eq!(failure.kind, ModelFailureKind::OutputLimit);
        assert_eq!(failure.provider_code.as_deref(), Some("length"));
        assert!(!failure.kind.uses_provider_recovery());
        let events = std::iter::from_fn(|| events.try_recv().ok()).collect::<Vec<_>>();
        assert!(!events.iter().any(|event| matches!(
            event,
            ModelStreamEvent::ToolCallCompleted { .. } | ModelStreamEvent::Completed
        )));
        assert!(events.iter().any(|event| matches!(event, ModelStreamEvent::Usage { usage } if usage.output_tokens == Some(8192) && usage.reasoning_tokens == Some(7889))));
        let texts = events
            .iter()
            .filter_map(|event| match event {
                ModelStreamEvent::TextDelta { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();
        assert_eq!(texts, content);
        assert_eq!(events.iter().any(|event| matches!(event, ModelStreamEvent::ProviderContinuation { continuation: ProviderContinuation::OpenaiChat { reasoning_content } } if reasoning_content == reasoning)), !reasoning.is_empty());
        let nonstream = parse_openai_chat_response(json!({"choices":[{"finish_reason":"length","message":{"role":"assistant","content":content,"reasoning_content":reasoning}}]})).unwrap_err();
        assert_eq!(
            nonstream.downcast_ref::<ModelFailure>().unwrap().kind,
            ModelFailureKind::OutputLimit
        );
    }
}

#[tokio::test]
async fn responses_reasoning_only_output_limit_preserves_native_continuation() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                sse(concat!(
                    "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"reasoning-output-limit\"}}\n\n",
                    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"reasoning reached the physical output boundary\"}\n\n",
                    "data: {\"type\":\"response.reasoning_summary_text.done\"}\n\n",
                    "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"reasoning-output-limit\",\"encrypted_content\":\"opaque-output-limit\"}}\n\n",
                    "data: {\"type\":\"response.incomplete\",\"response\":{\"error\":null,\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"output\":[{\"type\":\"reasoning\",\"id\":\"reasoning-output-limit\",\"encrypted_content\":\"opaque-output-limit\"}],\"usage\":{\"input_tokens\":10,\"output_tokens\":4096,\"total_tokens\":4106,\"output_tokens_details\":{\"reasoning_tokens\":4096}}}}\n\n"
                ))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "glm-5.3".to_string(),
        None,
        &LlmConfig {
            max_retries: 5,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let (stream, mut events) = tokio::sync::mpsc::unbounded_channel();
    let error = client
        .create_completion_measured_stream(
            vec![Message {
                role: "user".to_string(),
                content: "continue".to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            Vec::new(),
            None,
            stream,
        )
        .await
        .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::OutputLimit);
    assert!(!failure.kind.uses_provider_recovery());
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    let events = std::iter::from_fn(|| events.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::ProviderContinuation {
            continuation: ProviderContinuation::OpenaiResponses { reasoning_items }
        } if reasoning_items.iter().any(|item| {
            item["id"] == "reasoning-output-limit"
                && item["encrypted_content"] == "opaque-output-limit"
        })
    )));
    assert!(!events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::Failed { message }
            if message.contains("reasoning reached the physical output boundary")
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::Incomplete { reason }
            if reason == "max_output_tokens"
    )));
}

#[tokio::test]
async fn responses_reasoning_done_before_missing_terminal_continues_without_provider_recovery() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                sse(concat!(
                    "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"reasoning-recovered\"}}\n\n",
                    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"completed reasoning progress\"}\n\n",
                    "data: {\"type\":\"response.reasoning_summary_text.done\"}\n\n",
                    "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"reasoning-recovered\",\"encrypted_content\":\"opaque-recovered\"}}\n\n",
                    "event: error\n",
                    "data: {\"type\":\"error\",\"code\":\"internal_server_error\",\"message\":\"upstream stream closed before a terminal event (last event: response.output_item.done)\",\"sequence_number\":0}\n\n"
                ))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "glm-5.3".to_string(),
        None,
        &LlmConfig {
            max_retries: 5,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let (stream, mut events) = tokio::sync::mpsc::unbounded_channel();
    let error = client
        .create_completion_measured_stream(
            vec![Message {
                role: "user".to_string(),
                content: "continue".to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            Vec::new(),
            None,
            stream,
        )
        .await
        .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::EmptyResponse);
    assert!(!failure.kind.uses_provider_recovery());
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    let events = std::iter::from_fn(|| events.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::ProviderContinuation {
            continuation: ProviderContinuation::OpenaiResponses { reasoning_items }
        } if reasoning_items.iter().any(|item| {
            item["id"] == "reasoning-recovered"
                && item["encrypted_content"] == "opaque-recovered"
        })
    )));
    assert!(!events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::Failed { message }
            if message.contains("internal_server_error")
    )));
}

#[tokio::test]
async fn all_protocols_deliver_first_text_delta_before_http_body_completes() {
    // The second chunk of every response is held behind a semaphore. This
    // is a real streaming HTTP body, not a pre-concatenated Body::from:
    // receiving `early` while the request task is still blocked proves
    // that ProtocolClient forwards bytes before response completion.
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let chat_gate = gate.clone();
    let responses_gate = gate.clone();
    let anthropic_gate = gate.clone();
    let gemini_gate = gate.clone();
    let app = Router::new()
        .route(
            "/chat/completions",
            post(move || {
                let gate = chat_gate.clone();
                async move {
                    gated_sse(
                        vec![
                            "data: {\"choices\":[{\"delta\":{\"content\":\"early\"}}]}\n\n",
                            concat!(
                                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                                "data: [DONE]\n\n"
                            ),
                        ],
                        gate,
                    )
                }
            }),
        )
        .route(
            "/responses",
            post(move || {
                let gate = responses_gate.clone();
                async move {
                    gated_sse(
                        vec![
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"early\"}\n\n",
                            "data: {\"type\":\"response.completed\",\"response\":{}}\n\n",
                        ],
                        gate,
                    )
                }
            }),
        )
        .route(
            "/messages",
            post(move || {
                let gate = anthropic_gate.clone();
                async move {
                    gated_sse(
                        vec![
                            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"early\"}}\n\n",
                            "data: {\"type\":\"message_stop\"}\n\n",
                        ],
                        gate,
                    )
                }
            }),
        )
        .route(
            "/models/test-model:streamGenerateContent",
            post(move || {
                let gate = gemini_gate.clone();
                async move {
                    gated_sse(
                        vec![
                            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"early\"}]}}]}\n\n",
                            "data: {\"candidates\":[{\"finishReason\":\"STOP\",\"content\":{\"parts\":[]}}]}\n\n",
                        ],
                        gate,
                    )
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let base_url = format!("http://{address}");

    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::OpenaiResponses,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let client = ProtocolClient::new(
            &ProviderConfig {
                protocol,
                base_url: base_url.clone(),
                ..ProviderConfig::default()
            },
            "test-model".to_string(),
            None,
            &LlmConfig::default(),
        )
        .unwrap();
        let prompt = vec![Message {
            role: "user".to_string(),
            content: "hello".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }];
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let request = tokio::spawn(async move {
            client
                .create_completion_measured_stream(prompt, Vec::new(), None, tx)
                .await
        });

        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap(),
            Some(ModelStreamEvent::Started),
            "protocol={protocol:?}"
        );
        let first_text = loop {
            let event = tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap()
                .expect("stream closed before text delta");
            if let ModelStreamEvent::TextDelta { text } = event {
                break text;
            }
        };
        assert_eq!(first_text, "early", "protocol={protocol:?}");
        assert!(
            !request.is_finished(),
            "protocol={protocol:?} completed before the gated HTTP body"
        );

        gate.add_permits(1);
        let response = tokio::time::timeout(Duration::from_secs(1), request)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(response.content, "early", "protocol={protocol:?}");
        assert!(
            std::iter::from_fn(|| rx.try_recv().ok())
                .any(|event| event == ModelStreamEvent::Completed),
            "protocol={protocol:?}"
        );
    }
}

#[tokio::test]
async fn streaming_idle_timeout_resets_after_every_received_chunk() {
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let route_gate = Arc::clone(&gate);
    let app = Router::new().route(
        "/chat/completions",
        post(move || {
            let gate = Arc::clone(&route_gate);
            async move {
                gated_sse(
                    vec![
                        "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n",
                        "data: {\"choices\":[{\"delta\":{\"content\":\"b\"}}]}\n\n",
                        concat!(
                            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                            "data: [DONE]\n\n"
                        ),
                    ],
                    gate,
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 1,
            stream_idle_timeout_secs: 1,
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let prompt = vec![Message {
        role: "user".to_string(),
        content: "hello".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }];
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let request = tokio::spawn(async move {
        client
            .create_completion_measured_stream(prompt, Vec::new(), None, tx)
            .await
    });
    tokio::time::sleep(Duration::from_millis(600)).await;
    gate.add_permits(1);
    tokio::time::sleep(Duration::from_millis(600)).await;
    gate.add_permits(1);

    let response = tokio::time::timeout(Duration::from_secs(1), request)
        .await
        .expect("active stream should outlive one idle window")
        .unwrap()
        .unwrap();
    assert_eq!(response.content, "ab");
}

#[tokio::test]
async fn streaming_distinguishes_first_byte_timeout_from_provider_outage() {
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let route_gate = Arc::clone(&gate);
    let app = Router::new().route(
        "/chat/completions",
        post(move || {
            let gate = Arc::clone(&route_gate);
            async move {
                gated_first_sse(
                    vec![concat!(
                        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                        "data: [DONE]\n\n"
                    )],
                    gate,
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 0,
            first_byte_timeout_secs: 1,
            stream_idle_timeout_secs: 5,
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let error = client
        .create_completion_measured_stream(
            vec![Message {
                role: "user".to_string(),
                content: "large prompt".to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            Vec::new(),
            None,
            tx,
        )
        .await
        .unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::FirstByteTimeout);
    assert!(failure.kind.is_request_scoped_latency());
}

#[tokio::test]
async fn streaming_reports_stall_only_after_forwarding_received_output() {
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let route_gate = Arc::clone(&gate);
    let app = Router::new().route(
        "/chat/completions",
        post(move || {
            let gate = Arc::clone(&route_gate);
            async move {
                gated_sse(
                    vec![
                        "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
                        concat!(
                            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                            "data: [DONE]\n\n"
                        ),
                    ],
                    gate,
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 0,
            first_byte_timeout_secs: 5,
            stream_idle_timeout_secs: 1,
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let request = tokio::spawn(async move {
        client
            .create_completion_measured_stream(
                vec![Message {
                    role: "user".to_string(),
                    content: "hello".to_string(),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                }],
                Vec::new(),
                None,
                tx,
            )
            .await
    });
    let partial = loop {
        match tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            ModelStreamEvent::TextDelta { text } => break text,
            _ => continue,
        }
    };
    assert_eq!(partial, "partial");
    let error = request.await.unwrap().unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::StreamStalled);
    assert!(failure.kind.is_request_scoped_latency());
}

#[tokio::test]
async fn provider_probe_verifies_catalog_stream_and_tool_call_separately() {
    let app = Router::new()
        .route(
            "/models",
            get(|| async { Json(json!({"data":[{"id":"test-model"}]})) }),
        )
        .route(
            "/chat/completions",
            post(|Json(body): Json<Value>| async move {
                if body.get("tools").and_then(Value::as_array).is_some_and(|v| !v.is_empty()) {
                    sse(concat!(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"probe-1\",\"function\":{\"name\":\"morphz_probe\",\"arguments\":\"{\\\"value\\\":\\\"MORPHZ_OK\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                        "data: [DONE]\n\n"
                    ))
                } else {
                    sse(concat!(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"MORPHZ_OK\"},\"finish_reason\":\"stop\"}]}\n\n",
                        "data: [DONE]\n\n"
                    ))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let mut config = AppConfig::default();
    config.llm.model = "test-model".to_string();
    config.providers.insert(
        "local".to_string(),
        ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
    );

    let probe = probe_provider(&config, "local", Some("test-model"))
        .await
        .unwrap();

    assert_eq!(probe.models_discovered, 1);
    assert_eq!(probe.selected_model_available, Some(true));
    assert!(probe.completion_stream_verified);
    assert!(probe.tool_call_verified);
    assert!(probe.normalized_stream_events >= 8);
    assert!(probe.catalog_error.is_none());
}
