//! Claude subscription OAuth wire compatibility.
//!
//! Anthropic's subscription endpoint applies a Claude Code request profile in
//! addition to bearer-token authentication. Keep that volatile compatibility
//! surface isolated from the generic Anthropic Messages adapter so API-key and
//! third-party compatible providers retain their ordinary wire contract.

use super::auth::CLAUDE_CLI_VERSION;
use crate::llm::ToolDefinition;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};

const CLAUDE_CLI_IDENTITY: &str = "You are Claude Code, Anthropic's official CLI for Claude.";
const CCH_SEED: u64 = 0x4D65_9218_E32A_3268;

#[derive(Debug, Default)]
pub(crate) struct ClaudeOAuthToolAliases {
    forward: BTreeMap<String, String>,
    reverse: HashMap<String, String>,
}

impl ClaudeOAuthToolAliases {
    pub(crate) fn for_tools(tools: &[ToolDefinition], device_id: &str) -> Self {
        let server = hex_prefix(
            &Sha256::digest(
                [
                    b"morphz-claude-mcp-server-v1\0".as_slice(),
                    device_id.as_bytes(),
                ]
                .concat(),
            ),
            12,
        );
        let mut aliases = Self::default();
        for tool in tools {
            if is_mcp_tool_name(&tool.name) {
                continue;
            }
            let digest = Sha256::digest(
                [
                    b"morphz-claude-mcp-tool-v1\0".as_slice(),
                    device_id.as_bytes(),
                    b"\0",
                    tool.name.as_bytes(),
                ]
                .concat(),
            );
            let tool_id = hex_prefix(&digest, 8);
            let prefix = format!("mcp__{server}__{tool_id}_");
            let suffix = semantic_tool_suffix(&tool.name, 64usize.saturating_sub(prefix.len()));
            let alias = format!("{prefix}{suffix}");
            aliases.forward.insert(tool.name.clone(), alias.clone());
            aliases.reverse.insert(alias, tool.name.clone());
        }
        aliases
    }

    fn rename_request(&self, body: &mut Value) {
        if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
            for tool in tools {
                rename_request_object_name(tool, &self.forward);
            }
        }
        if let Some(choice) = body.get_mut("tool_choice") {
            rename_request_object_name(choice, &self.forward);
        }
        if let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) {
            for message in messages {
                if let Some(content) = message.get_mut("content") {
                    rename_request_name_values(content, &self.forward);
                }
            }
        }
    }

    pub(crate) fn restore_event(&self, event: &mut Value) {
        restore_name_values(event, &self.reverse);
    }
}

pub(crate) fn message_cache_slots(model: &str, has_system: bool) -> usize {
    // Claude Code always pins slot 1 on `CLAUDE_CLI_IDENTITY`. Models supporting
    // mid-conversation system turns also pin slot 2 on relocated system text.
    let header_slots = 1 + usize::from(has_system && !uses_legacy_system_reminder(model));
    4usize.saturating_sub(header_slots)
}

pub(crate) fn adapt_request(
    model: &str,
    request_context: &BTreeMap<String, String>,
    tools: &[ToolDefinition],
    mut body: Value,
) -> (Value, ClaudeOAuthToolAliases) {
    // Clear inherited markers from request header sections (`tools`/`system`),
    // while keeping message boundaries so they can be upgraded to 1h within the
    // 4-slot budget without busting on Morphz's dynamic Context tail.
    clear_header_cache_breakpoints(&mut body);
    let device_id = request_context
        .get("device_id")
        .map(String::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("0000000000000000000000000000000000000000000000000000000000000000");
    let account_uuid = request_context
        .get("account_uuid")
        .map(String::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("00000000-0000-5000-8000-000000000000");
    let raw_session = request_context
        .get("session_id")
        .map(String::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(account_uuid);
    let session_id = stable_uuid("morphz-claude-session-v1", raw_session);

    let original_system = collect_system_text(&body);
    let has_system = !original_system.is_empty();
    let message_text = last_user_text(&body);
    let fingerprint = billing_fingerprint(&message_text);
    body["system"] = json!([
        {
            "type": "text",
            "text": format!(
                "x-anthropic-billing-header: cc_version={CLAUDE_CLI_VERSION}.{fingerprint}; cc_entrypoint=cli; cch=00000;"
            )
        },
        {
            "type": "text",
            "text": CLAUDE_CLI_IDENTITY,
            "cache_control": {"type": "ephemeral", "ttl": "1h"}
        }
    ]);
    let (relocated_system_idx, legacy_reminder_end_idx) =
        relocate_system_prompt_and_date(&mut body, model, original_system);
    let remaining_slots = message_cache_slots(model, has_system);
    let upgraded =
        upgrade_and_cap_message_cache_breakpoints(&mut body, remaining_slots, relocated_system_idx);
    if upgraded == 0 && remaining_slots > 0 {
        if let Some((msg_idx, block_idx)) = legacy_reminder_end_idx {
            if let Some(block) = body
                .pointer_mut(&format!("/messages/{msg_idx}/content/{block_idx}"))
                .and_then(Value::as_object_mut)
            {
                block.insert(
                    "cache_control".to_string(),
                    json!({"type": "ephemeral", "ttl": "1h"}),
                );
            }
        }
    }

    let user_id = format!(
        "{{\"device_id\":{},\"account_uuid\":{},\"session_id\":{}}}",
        serde_json::to_string(device_id).unwrap_or_else(|_| "\"\"".to_string()),
        serde_json::to_string(account_uuid).unwrap_or_else(|_| "\"\"".to_string()),
        serde_json::to_string(&session_id).unwrap_or_else(|_| "\"\"".to_string()),
    );
    body["metadata"] = json!({"user_id": user_id});

    let aliases = ClaudeOAuthToolAliases::for_tools(tools, device_id);
    aliases.rename_request(&mut body);
    (body, aliases)
}

pub(crate) fn finalize_body(mut body: Value) -> Result<Value, String> {
    let Some(billing) = body
        .pointer("/system/0/text")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    else {
        return Err("Claude OAuth request is missing its billing identity block".to_string());
    };
    if !billing.starts_with("x-anthropic-billing-header:") || !billing.contains("cch=00000;") {
        return Err("Claude OAuth billing identity is missing the CCH placeholder".to_string());
    }

    let mut normalized = body.clone();
    normalize_cch_value(&mut normalized);
    let bytes = serde_json::to_vec(&normalized)
        .map_err(|error| format!("serialize Claude OAuth CCH input: {error}"))?;
    let cch = format!("{:05x}", xxhash64(&bytes, CCH_SEED) & 0x0f_ffff);
    body["system"][0]["text"] =
        Value::String(billing.replacen("cch=00000;", &format!("cch={cch};"), 1));
    Ok(body)
}

pub(crate) fn betas(body: &Value) -> String {
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let haiku_5_5 = is_claude_haiku_5_5(model);
    let legacy_system = uses_legacy_system_reminder(model);
    let thinking_kind = thinking_type(body);
    let display = body
        .pointer("/thinking/display")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let mut values = Vec::with_capacity(20);
    if !haiku_5_5 {
        values.push("claude-code-20250219");
    }
    values.extend(["oauth-2025-04-20", "interleaved-thinking-2025-05-14"]);
    if display.is_none() {
        values.push("redact-thinking-2026-02-12");
    }
    values.extend([
        "context-management-2025-06-27",
        "prompt-caching-scope-2026-01-05",
    ]);
    if haiku_5_5 {
        values.push("claude-code-20250219");
    }
    if !legacy_system {
        if claude_model_has_per_turn_effort(model) {
            values.push("per-turn-control-2026-07-01");
        }
        if !is_claude_sonnet_5(model) {
            values.push("mid-conversation-tool-changes-2026-07-01");
        }
    } else if claude_model_has_per_turn_effort(model) {
        values.push("per-turn-control-2026-07-01");
    }
    if body_has_advisor_tool(body) {
        values.push("advisor-tool-2026-03-01");
    }
    values.extend([
        "tool-provenance-2026-10-26",
        "thinking-token-count-2026-05-13",
    ]);
    if body_uses_advanced_tool_use(body) {
        values.push("advanced-tool-use-2025-11-20");
    }
    if !legacy_system && (claude_model_uses_progress_display(model) || messages_have_clear_at(body))
    {
        values.push("mid-conversation-system-clear-at-2026-08-21");
    }
    if (!is_claude_haiku(model) || haiku_5_5) && thinking_kind != "disabled" {
        values.push("effort-2025-11-24");
    }
    if body.get("safeguards").is_some() {
        values.push("dangerous-tool-use-2026-09-03");
    }
    if body.get("fallbacks").is_some() {
        values.push("server-side-fallback-2026-06-01");
    }
    if body.get("fallback_credit_token").is_some() || body.get("fallbacks").is_some() {
        values.push("fallback-credit-2026-06-01");
    }
    if body.pointer("/thinking/block_binding").is_some()
        || (claude_model_uses_progress_display(model) && thinking_kind != "disabled")
    {
        values.push("thinking-binding-controls-2026-08-01");
    }
    if thinking_kind != "disabled"
        && display.is_some_and(|value| value.eq_ignore_ascii_case("updates"))
    {
        values.push("thinking-display-updates-2026-08-18");
    }
    values.push("extended-cache-ttl-2025-04-11");
    if body.get("thread").is_some_and(Value::is_object) {
        values.push("message-threads-2026-08-12");
    }
    values.join(",")
}

fn canonical_claude_model(model: &str) -> String {
    let normalized = model.trim().to_ascii_lowercase();
    normalized
        .rsplit('/')
        .next()
        .unwrap_or(&normalized)
        .to_string()
}

fn matches_model_variant(model: &str, prefix: &str) -> bool {
    model == prefix
        || model
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('-') || rest.starts_with('['))
}

fn is_claude_haiku(model: &str) -> bool {
    canonical_claude_model(model).contains("haiku")
}

fn is_claude_opus_5_5(model: &str) -> bool {
    let model = canonical_claude_model(model);
    model == "claude-opus-5-5" || model.starts_with("claude-opus-5-5[")
}

fn is_claude_sonnet_5_5(model: &str) -> bool {
    matches_model_variant(&canonical_claude_model(model), "claude-sonnet-5-5")
}

fn is_claude_sonnet_5(model: &str) -> bool {
    let model = canonical_claude_model(model);
    !is_claude_sonnet_5_5(&model) && matches_model_variant(&model, "claude-sonnet-5")
}

fn is_claude_haiku_5_5(model: &str) -> bool {
    let model = canonical_claude_model(model);
    matches_model_variant(&model, "claude-haiku-5-5")
        || matches_model_variant(&model, "claude-haiku-5.5")
}

fn is_claude_fable_5_1(model: &str) -> bool {
    let model = canonical_claude_model(model);
    model.starts_with("claude-fable-5-1") || model.starts_with("claude-fable-5.1")
}

fn is_claude_fable_5_2(model: &str) -> bool {
    let model = canonical_claude_model(model);
    matches_model_variant(&model, "claude-fable-5-2")
        || matches_model_variant(&model, "claude-fable-5.2")
}

fn claude_model_has_per_turn_effort(model: &str) -> bool {
    is_claude_opus_5_5(model)
        || is_claude_fable_5_1(model)
        || is_claude_fable_5_2(model)
        || is_claude_sonnet_5_5(model)
        || is_claude_haiku_5_5(model)
}

fn claude_model_uses_progress_display(model: &str) -> bool {
    is_claude_opus_5_5(model)
        || is_claude_fable_5_1(model)
        || is_claude_fable_5_2(model)
        || is_claude_sonnet_5(model)
        || is_claude_sonnet_5_5(model)
        || is_claude_haiku_5_5(model)
}

fn thinking_type(body: &Value) -> String {
    body.pointer("/thinking/type")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

fn messages_have_clear_at(body: &Value) -> bool {
    body.get("messages")
        .and_then(Value::as_array)
        .is_some_and(|messages| {
            messages
                .iter()
                .any(|message| message.get("clear_at").is_some())
        })
}

fn body_has_advisor_tool(body: &Value) -> bool {
    body.get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| {
            tools.iter().any(|tool| {
                tool.get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|tool_type| {
                        tool_type
                            .trim()
                            .to_ascii_lowercase()
                            .starts_with("advisor_")
                    })
            })
        })
}

fn body_uses_advanced_tool_use(body: &Value) -> bool {
    body.get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| {
            tools.iter().any(|tool| {
                let is_tool_search =
                    tool.get("type")
                        .and_then(Value::as_str)
                        .is_some_and(|tool_type| {
                            tool_type
                                .trim()
                                .to_ascii_lowercase()
                                .starts_with("tool_search_tool_")
                        });
                is_tool_search
                    || tool
                        .get("defer_loading")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    || tool.get("input_examples").is_some()
                    || tool.get("allowed_callers").is_some()
            })
        })
}

pub(crate) fn session_id(body: &Value) -> Option<String> {
    let encoded = body.pointer("/metadata/user_id")?.as_str()?;
    serde_json::from_str::<Value>(encoded)
        .ok()?
        .get("session_id")?
        .as_str()
        .map(ToOwned::to_owned)
}

pub(crate) fn fresh_request_id() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        let digest = Sha256::digest(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos().to_le_bytes().to_vec())
                .unwrap_or_default(),
        );
        bytes.copy_from_slice(&digest[..16]);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format_uuid(bytes)
}

fn collect_system_text(body: &Value) -> Vec<String> {
    match body.get("system") {
        Some(Value::String(text)) if !text.trim().is_empty() => vec![text.clone()],
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|block| {
                (block.get("type").and_then(Value::as_str) == Some("text"))
                    .then(|| block.get("text").and_then(Value::as_str))
                    .flatten()
                    .filter(|text| !text.trim().is_empty())
                    .map(ToOwned::to_owned)
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn clear_header_cache_breakpoints(body: &mut Value) {
    if let Some(object) = body.as_object_mut() {
        object.remove("cache_control");
    }
    if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools {
            if let Some(object) = tool.as_object_mut() {
                object.remove("cache_control");
            }
        }
    }
    if let Some(system) = body.get_mut("system").and_then(Value::as_array_mut) {
        for block in system {
            if let Some(object) = block.as_object_mut() {
                object.remove("cache_control");
            }
        }
    }
}

fn current_date_reminder_block() -> Value {
    let today = chrono::Local::now().format("%Y-%m-%d");
    json!({
        "type": "text",
        "text": format!(
            "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# currentDate\nToday's date is {today}.\n\n      IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.\n</system-reminder>\n\n"
        )
    })
}

fn system_reminder_block(text: &str) -> Value {
    json!({
        "type": "text",
        "text": format!(
            "<system-reminder>\n{text}{}\n</system-reminder>",
            if text.ends_with('\n') { "" } else { "\n" }
        )
    })
}

fn relocate_system_prompt_and_date(
    body: &mut Value,
    model: &str,
    system: Vec<String>,
) -> (Option<usize>, Option<(usize, usize)>) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return (None, None);
    };
    let Some(first_user) = messages
        .iter()
        .position(|message| message.get("role").and_then(Value::as_str) == Some("user"))
    else {
        return (None, None);
    };
    let date_block = current_date_reminder_block();
    if system.is_empty() {
        prepend_user_blocks(&mut messages[first_user], vec![date_block]);
        return (None, None);
    }
    if uses_legacy_system_reminder(model) {
        let mut prefix = Vec::with_capacity(1 + system.len());
        prefix.push(date_block);
        prefix.extend(system.iter().map(|text| system_reminder_block(text)));
        let end_block_idx = prepend_user_blocks(&mut messages[first_user], prefix);
        return (None, end_block_idx.map(|idx| (first_user, idx)));
    }
    let starts_with_tool_result = messages[first_user]
        .get("content")
        .and_then(Value::as_array)
        .and_then(|blocks| blocks.first())
        .and_then(|block| block.get("type"))
        .and_then(Value::as_str)
        == Some("tool_result");
    let system_message = json!({
        "role": "system",
        "content": [{
            "type": "text",
            "text": system.join("\n\n"),
            "cache_control": {"type": "ephemeral", "ttl": "1h"}
        }]
    });
    if !starts_with_tool_result {
        // Place the daily date turn and static system message strictly ahead of
        // the first user Context so its dynamic tail never busts system cache.
        messages.insert(first_user, json!({"role": "user", "content": [date_block]}));
        messages.insert(first_user + 1, system_message);
        (Some(first_user + 1), None)
    } else {
        prepend_user_blocks(&mut messages[first_user], vec![date_block]);
        messages.insert(first_user + 1, system_message);
        (Some(first_user + 1), None)
    }
}

fn upgrade_and_cap_message_cache_breakpoints(
    body: &mut Value,
    remaining_slots: usize,
    skip_message_index: Option<usize>,
) -> usize {
    let mut kept = 0usize;
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return 0;
    };
    for (msg_idx, message) in messages.iter_mut().enumerate() {
        if Some(msg_idx) == skip_message_index {
            continue;
        }
        let Some(blocks) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for block in blocks {
            if matches!(
                block.get("type").and_then(Value::as_str),
                Some("thinking" | "redacted_thinking")
            ) {
                continue;
            }
            let Some(object) = block.as_object_mut() else {
                continue;
            };
            if !object.contains_key("cache_control") {
                continue;
            }
            if kept < remaining_slots {
                object.insert(
                    "cache_control".to_string(),
                    json!({"type": "ephemeral", "ttl": "1h"}),
                );
                kept += 1;
            } else {
                object.remove("cache_control");
            }
        }
    }
    kept
}

fn prepend_user_blocks(message: &mut Value, mut prefix: Vec<Value>) -> Option<usize> {
    let prefix_len = prefix.len();
    let object = message.as_object_mut()?;
    let content = object.remove("content").unwrap_or(Value::Array(Vec::new()));
    let mut existing = match content {
        Value::Array(blocks) => blocks,
        Value::String(text) => vec![json!({"type": "text", "text": text})],
        _ => Vec::new(),
    };
    let leading_results = existing
        .iter()
        .take_while(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"))
        .count();
    let tail = existing.split_off(leading_results);
    existing.append(&mut prefix);
    existing.extend(tail);
    object.insert("content".to_string(), Value::Array(existing));
    prefix_len
        .checked_sub(1)
        .map(|offset| leading_results + offset)
}

fn last_user_text(body: &Value) -> String {
    let mut last = String::new();
    for message in body
        .get("messages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let candidate = match message.get("content") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Array(blocks)) => blocks
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .next_back()
                .unwrap_or_default()
                .to_string(),
            _ => String::new(),
        };
        if !candidate.is_empty() {
            last = candidate;
        }
    }
    last
}

fn billing_fingerprint(message: &str) -> String {
    // Claude Code samples UTF-16 code units rather than scalar values, with
    // isolated surrogates normalized through UTF-16 lossy decoding.
    let units = message.encode_utf16().collect::<Vec<_>>();
    let mut sampled = ['0' as u16; 3];
    for (slot, index) in sampled.iter_mut().zip([4usize, 7, 20]) {
        if let Some(&unit) = units.get(index) {
            *slot = unit;
        }
    }
    let mut input = String::from("59cf53e54c78");
    input.push_str(&String::from_utf16_lossy(&sampled));
    input.push_str(CLAUDE_CLI_VERSION);
    hex_prefix(&Sha256::digest(input.as_bytes()), 3)
}

fn stable_uuid(namespace: &str, value: &str) -> String {
    let digest = Sha256::digest([namespace.as_bytes(), b"\0", value.as_bytes()].concat());
    let mut bytes: [u8; 16] = digest[..16].try_into().unwrap_or([0; 16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format_uuid(bytes)
}

fn format_uuid(bytes: [u8; 16]) -> String {
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

fn is_mcp_tool_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("mcp__") else {
        return false;
    };
    rest.find("__")
        .is_some_and(|index| index > 0 && index + 2 < rest.len())
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn semantic_tool_suffix(name: &str, limit: usize) -> String {
    let mut result = String::with_capacity(limit);
    let mut separator = false;
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-') {
            if separator && !result.is_empty() && result.len() < limit {
                result.push('_');
            }
            separator = false;
            if result.len() >= limit {
                break;
            }
            result.push(char::from(byte));
        } else {
            separator = !result.is_empty();
        }
    }
    let result = result.trim_matches(['_', '-']);
    if result.is_empty() {
        "tool".chars().take(limit.max(1)).collect()
    } else {
        result.to_string()
    }
}

fn rename_request_object_name(value: &mut Value, names: &BTreeMap<String, String>) {
    let mapped = value
        .get("name")
        .and_then(Value::as_str)
        .and_then(|name| names.get(name))
        .cloned();
    if let Some(mapped) = mapped {
        value["name"] = Value::String(mapped);
    }
}

fn rename_request_name_values(value: &mut Value, names: &BTreeMap<String, String>) {
    match value {
        Value::Array(values) => {
            for value in values {
                rename_request_name_values(value, names);
            }
        }
        Value::Object(object) => {
            if matches!(
                object.get("type").and_then(Value::as_str),
                Some("thinking" | "redacted_thinking")
            ) {
                // Signed/opaque provider state must survive alias projection.
                return;
            }
            if object.get("type").and_then(Value::as_str) == Some("tool_use") {
                if let Some(Value::String(name)) = object.get_mut("name") {
                    if let Some(mapped) = names.get(name).cloned() {
                        *name = mapped;
                    }
                }
                // Never recurse into `input`: user/business tool arguments may
                // legitimately contain a `"name"` field equal to a tool name.
                return;
            }
            for (key, value) in object.iter_mut() {
                if key == "input" {
                    continue;
                }
                rename_request_name_values(value, names);
            }
        }
        _ => {}
    }
}

fn restore_name_values(value: &mut Value, names: &HashMap<String, String>) {
    match value {
        Value::Array(values) => {
            for value in values {
                restore_name_values(value, names);
            }
        }
        Value::Object(object) => {
            if matches!(
                object.get("type").and_then(Value::as_str),
                Some("thinking" | "redacted_thinking")
            ) {
                return;
            }
            if object.get("type").and_then(Value::as_str) == Some("tool_use") {
                if let Some(Value::String(name)) = object.get_mut("name") {
                    if let Some(mapped) = names.get(name).cloned() {
                        *name = mapped;
                    }
                }
                return;
            }
            for (key, value) in object.iter_mut() {
                if key == "input" {
                    continue;
                }
                restore_name_values(value, names);
            }
        }
        _ => {}
    }
}

fn normalize_cch_value(value: &mut Value) {
    match value {
        Value::Array(values) => {
            for value in values {
                normalize_cch_value(value);
            }
        }
        Value::Object(object) => {
            object.remove("max_tokens");
            object.remove("fallbacks");
            object.remove("fallback_credit_token");
            if object.get("model").is_some_and(Value::is_string) {
                object.insert("model".to_string(), Value::String(String::new()));
            }
            for value in object.values_mut() {
                normalize_cch_value(value);
            }
        }
        _ => {}
    }
}

fn uses_legacy_system_reminder(model: &str) -> bool {
    let model = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .trim()
        .to_ascii_lowercase();
    matches!(
        model.as_str(),
        "claude-3-5-haiku-20241022"
            | "claude-3-5-haiku-latest"
            | "claude-3-7-sonnet-20250219"
            | "claude-3-7-sonnet-latest"
            | "claude-haiku-4-5"
            | "claude-haiku-4-5-20251001"
            | "claude-opus-4"
            | "claude-opus-4-20250514"
            | "claude-opus-4-1"
            | "claude-opus-4-1-20250805"
            | "claude-opus-4-5"
            | "claude-opus-4-5-20251101"
            | "claude-opus-4-6"
            | "claude-opus-4-7"
            | "claude-sonnet-4"
            | "claude-sonnet-4-20250514"
            | "claude-sonnet-4-5"
            | "claude-sonnet-4-5-20250929"
            | "claude-sonnet-4-6"
    )
}

fn hex_prefix(bytes: &[u8], digits: usize) -> String {
    let mut output = String::with_capacity(digits);
    for byte in bytes {
        output.push_str(&format!("{byte:02x}"));
        if output.len() >= digits {
            output.truncate(digits);
            break;
        }
    }
    output
}

fn xxhash64(input: &[u8], seed: u64) -> u64 {
    const P1: u64 = 11_400_714_785_074_694_791;
    const P2: u64 = 14_029_467_366_897_019_727;
    const P3: u64 = 1_609_587_929_392_839_161;
    const P4: u64 = 9_650_029_242_287_828_579;
    const P5: u64 = 2_870_177_450_012_600_261;

    fn round(mut accumulator: u64, lane: u64) -> u64 {
        accumulator = accumulator.wrapping_add(lane.wrapping_mul(P2));
        accumulator.rotate_left(31).wrapping_mul(P1)
    }
    fn merge(mut hash: u64, lane: u64) -> u64 {
        hash ^= round(0, lane);
        hash.wrapping_mul(P1).wrapping_add(P4)
    }
    fn read_u64(bytes: &[u8]) -> u64 {
        u64::from_le_bytes(bytes[..8].try_into().unwrap_or([0; 8]))
    }
    fn read_u32(bytes: &[u8]) -> u32 {
        u32::from_le_bytes(bytes[..4].try_into().unwrap_or([0; 4]))
    }

    let mut offset = 0;
    let mut hash = if input.len() >= 32 {
        let mut v1 = seed.wrapping_add(P1).wrapping_add(P2);
        let mut v2 = seed.wrapping_add(P2);
        let mut v3 = seed;
        let mut v4 = seed.wrapping_sub(P1);
        while offset + 32 <= input.len() {
            v1 = round(v1, read_u64(&input[offset..]));
            v2 = round(v2, read_u64(&input[offset + 8..]));
            v3 = round(v3, read_u64(&input[offset + 16..]));
            v4 = round(v4, read_u64(&input[offset + 24..]));
            offset += 32;
        }
        let mut hash = v1
            .rotate_left(1)
            .wrapping_add(v2.rotate_left(7))
            .wrapping_add(v3.rotate_left(12))
            .wrapping_add(v4.rotate_left(18));
        hash = merge(hash, v1);
        hash = merge(hash, v2);
        hash = merge(hash, v3);
        merge(hash, v4)
    } else {
        seed.wrapping_add(P5)
    };
    hash = hash.wrapping_add(input.len() as u64);
    while offset + 8 <= input.len() {
        let lane = round(0, read_u64(&input[offset..]));
        hash ^= lane;
        hash = hash.rotate_left(27).wrapping_mul(P1).wrapping_add(P4);
        offset += 8;
    }
    if offset + 4 <= input.len() {
        hash ^= u64::from(read_u32(&input[offset..])).wrapping_mul(P1);
        hash = hash.rotate_left(23).wrapping_mul(P2).wrapping_add(P3);
        offset += 4;
    }
    while offset < input.len() {
        hash ^= u64::from(input[offset]).wrapping_mul(P5);
        hash = hash.rotate_left(11).wrapping_mul(P1);
        offset += 1;
    }
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(P2);
    hash ^= hash >> 29;
    hash = hash.wrapping_mul(P3);
    hash ^ (hash >> 32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xxhash64_matches_reference_vector() {
        assert_eq!(xxhash64(b"", 0), 0xef46_db37_51d8_e999);
    }

    #[test]
    fn tool_aliases_are_mcp_shaped_and_reversible() {
        let tools = vec![ToolDefinition {
            name: "read".to_string(),
            description: "Read a file".to_string(),
            parameters: json!({"type": "object"}),
        }];
        let aliases = ClaudeOAuthToolAliases::for_tools(&tools, &"a".repeat(64));
        let alias = aliases.forward.get("read").unwrap();
        assert!(is_mcp_tool_name(alias));
        let mut event = json!({"type": "tool_use", "name": alias});
        aliases.restore_event(&mut event);
        assert_eq!(event["name"], "read");
    }

    #[test]
    fn tool_aliases_do_not_rewrite_business_name_fields_inside_tool_input() {
        let tools = vec![ToolDefinition {
            name: "read".to_string(),
            description: "Read a file".to_string(),
            parameters: json!({"type": "object"}),
        }];
        let aliases = ClaudeOAuthToolAliases::for_tools(&tools, &"a".repeat(64));
        let alias = aliases.forward.get("read").unwrap().clone();
        let mut request = json!({
            "tools": [{"name": "read", "description": "Read", "input_schema": {"type": "object"}}],
            "messages": [{
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": "tu_1",
                    "name": "read",
                    "input": {"name": "read", "nested": {"name": "read"}}
                }]
            }]
        });
        aliases.rename_request(&mut request);
        assert_eq!(request["tools"][0]["name"], alias);
        assert_eq!(request["messages"][0]["content"][0]["name"], alias);
        assert_eq!(
            request["messages"][0]["content"][0]["input"]["name"],
            "read"
        );
        assert_eq!(
            request["messages"][0]["content"][0]["input"]["nested"]["name"],
            "read"
        );

        let mut response = json!({
            "type": "content_block_start",
            "content_block": {
                "type": "tool_use",
                "id": "tu_1",
                "name": alias,
                "input": {"name": alias}
            }
        });
        aliases.restore_event(&mut response);
        assert_eq!(response["content_block"]["name"], "read");
        assert_eq!(response["content_block"]["input"]["name"], alias);
    }

    #[test]
    fn tool_aliases_never_touch_signed_or_redacted_thinking_blocks() {
        let tools = vec![ToolDefinition {
            name: "read".to_string(),
            description: "Read a file".to_string(),
            parameters: json!({"type":"object"}),
        }];
        let aliases = ClaudeOAuthToolAliases::for_tools(&tools, &"a".repeat(64));
        let blocks = json!([
            {"type":"thinking","thinking":"read","signature":"opaque","name":"read"},
            {"type":"redacted_thinking","data":"opaque-data","name":"read"}
        ]);
        let mut request = json!({"messages":[{"role":"assistant","content":blocks.clone()}]});
        aliases.rename_request(&mut request);
        assert_eq!(request["messages"][0]["content"], blocks);
        let mut event = json!({"type":"content_block_start","content_block":blocks[0]});
        aliases.restore_event(&mut event);
        assert_eq!(event["content_block"], blocks[0]);
    }

    #[test]
    fn oauth_replaces_inherited_cache_breakpoints_with_bounded_1h_markers() {
        let thinking = json!({"type":"thinking","thinking":"opaque","signature":"signed"});
        let body = json!({
            "system":[
                {"type":"text","text":"alpha","cache_control":{"type":"ephemeral"}},
                {"type":"text","text":"beta","cache_control":{"type":"ephemeral"}}
            ],
            "tools":[{"name":"read","input_schema":{"type":"object"},"cache_control":{"type":"ephemeral"}}],
            "messages":[
                {"role":"user","content":[{"type":"text","text":"hello","cache_control":{"type":"ephemeral"}}]},
                {"role":"assistant","content":[thinking.clone(),{"type":"text","text":"done","cache_control":{"type":"ephemeral"}}]}
            ]
        });
        let (adapted, _) = adapt_request("claude-opus-5", &BTreeMap::new(), &[], body);
        // Layout: [date user, relocated system (1h), original user (1h), assistant (1h)].
        assert_eq!(adapted["messages"][0]["role"], "user");
        assert_eq!(adapted["messages"][1]["role"], "system");
        assert_eq!(
            adapted["messages"][1]["content"][0]["text"],
            "alpha\n\nbeta"
        );
        assert_eq!(
            adapted["messages"][1]["content"][0]["cache_control"]["ttl"],
            "1h"
        );
        assert_eq!(adapted["messages"][2]["content"][0]["text"], "hello");
        assert_eq!(
            adapted["messages"][2]["content"][0]["cache_control"]["ttl"],
            "1h"
        );
        assert_eq!(adapted["messages"][3]["content"][0], thinking);
        assert_eq!(
            adapted["messages"][3]["content"][1]["cache_control"]["ttl"],
            "1h"
        );
        assert!(adapted["tools"][0].get("cache_control").is_none());
        let markers = adapted.to_string().matches("\"cache_control\"").count();
        assert_eq!(markers, 4);
        assert_eq!(adapted["system"][1]["cache_control"]["ttl"], "1h");
    }

    #[test]
    fn claude_oauth_hard_caps_total_breakpoints_at_four_and_strips_excess_5m() {
        let body = json!({
            "system": [{"type": "text", "text": "sys", "cache_control": {"type": "ephemeral"}}],
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": "p0", "cache_control": {"type": "ephemeral"}},
                    {"type": "text", "text": "p1", "cache_control": {"type": "ephemeral"}},
                    {"type": "text", "text": "p2", "cache_control": {"type": "ephemeral"}},
                    {"type": "text", "text": "p3", "cache_control": {"type": "ephemeral"}},
                    {"type": "text", "text": "p4", "cache_control": {"type": "ephemeral"}},
                    {"type": "text", "text": "tail"}
                ]
            }]
        });
        // Non-legacy model reserves slot 1 (identity) + slot 2 (relocated system), leaving 2 in messages.
        let (opus, _) = adapt_request("claude-opus-5", &BTreeMap::new(), &[], body.clone());
        let opus_str = opus.to_string();
        assert_eq!(opus_str.matches("\"cache_control\"").count(), 4);
        assert_eq!(opus_str.matches("\"ttl\":\"1h\"").count(), 4);
        assert!(opus["messages"][2]["content"][0]
            .get("cache_control")
            .is_some());
        assert!(opus["messages"][2]["content"][1]
            .get("cache_control")
            .is_some());
        assert!(opus["messages"][2]["content"][2]
            .get("cache_control")
            .is_none());

        // Legacy model reserves slot 1 (identity), leaving 3 in messages.
        let (sonnet, _) = adapt_request("claude-sonnet-4-6", &BTreeMap::new(), &[], body);
        let sonnet_str = sonnet.to_string();
        assert_eq!(sonnet_str.matches("\"cache_control\"").count(), 4);
        assert_eq!(sonnet_str.matches("\"ttl\":\"1h\"").count(), 4);
    }

    #[test]
    fn oauth_request_uses_cli_identity_session_and_dynamic_tool_profile() {
        let tools = vec![ToolDefinition {
            name: "read".to_string(),
            description: "Read a file".to_string(),
            parameters: json!({"type": "object"}),
        }];
        let context = BTreeMap::from([
            ("device_id".to_string(), "a".repeat(64)),
            (
                "account_uuid".to_string(),
                "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string(),
            ),
            ("session_id".to_string(), "morphz-session-1".to_string()),
        ]);
        let request = json!({
            "model": "claude-opus-5",
            "max_tokens": 64,
            "system": "Keep the answer concise.",
            "messages": [{"role": "user", "content": [{"type": "text", "text": "hello"}]}],
            "tools": [{"name": "read", "description": "Read a file", "input_schema": {"type": "object"}}]
        });
        let (request, aliases) = adapt_request("claude-opus-5", &context, &tools, request);

        assert!(request["system"][0]["text"].as_str().is_some_and(
            |text| text.starts_with("x-anthropic-billing-header: cc_version=2.1.321.")
        ));
        assert_eq!(request["system"][1]["text"], CLAUDE_CLI_IDENTITY);
        assert_eq!(request["messages"][1]["role"], "system");
        assert_eq!(
            request["messages"][1]["content"][0]["text"],
            "Keep the answer concise."
        );
        let encoded_user = request["metadata"]["user_id"].as_str().unwrap();
        let user: Value = serde_json::from_str(encoded_user).unwrap();
        assert_eq!(user["device_id"], "a".repeat(64));
        assert_eq!(user["account_uuid"], "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        assert!(user["session_id"]
            .as_str()
            .is_some_and(|value| value.len() == 36));

        let alias = request["tools"][0]["name"].as_str().unwrap();
        assert!(alias.starts_with("mcp__"));
        assert_eq!(aliases.reverse.get(alias).map(String::as_str), Some("read"));
        let beta = betas(&request);
        assert!(!beta.contains("mid-conversation-system-2026-04-07"));
        assert!(beta.contains("tool-provenance-2026-10-26"));
        assert!(beta.contains("thinking-token-count-2026-05-13"));
        assert!(beta.contains("mid-conversation-tool-changes-2026-07-01"));
        assert!(!beta.contains("advanced-tool-use-2025-11-20"));
        assert!(betas(&json!({
            "model": "claude-opus-5",
            "tools": [{"name": "search", "defer_loading": true}]
        }))
        .contains("advanced-tool-use-2025-11-20"));

        let utf16_fp = billing_fingerprint("你好😀world!!ok?123456");
        assert_eq!(utf16_fp.len(), 3);
        let scalar_fp = {
            let input = format!("59cf53e54c78000{}", CLAUDE_CLI_VERSION);
            hex_prefix(&Sha256::digest(input.as_bytes()), 3)
        };
        assert_ne!(utf16_fp, scalar_fp);

        let request = finalize_body(request).unwrap();
        assert!(request["system"][0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("cch=") && !text.contains("cch=00000;")));
    }

    #[test]
    fn legacy_claude_models_receive_system_reminders_not_system_turns() {
        let request = json!({
            "model": "claude-sonnet-4-6",
            "system": "Preserve this rule.",
            "messages": [{"role": "user", "content": "hello"}]
        });
        let (request, _) = adapt_request("claude-sonnet-4-6", &BTreeMap::new(), &[], request);
        assert!(!request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|message| message["role"] == "system"));
        assert!(request["messages"][0]["content"]
            .as_array()
            .unwrap()
            .iter()
            .any(|block| block["text"]
                .as_str()
                .is_some_and(|text| text.contains("Preserve this rule."))));
        assert!(!betas(&request).contains("mid-conversation-system-2026-04-07"));
    }
}
