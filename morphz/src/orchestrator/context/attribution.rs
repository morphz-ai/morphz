use super::*;

/// Use the same already-authorized text the model receives. In particular,
/// an Observation's representation is a tag ("full", "preview", ...),
/// not the representation's contents. Inspect only direct structural rows.
#[derive(Default)]
struct VisibleWeights {
    frames: HashMap<String, u64>,
    inbox: HashMap<String, u64>,
    mind_structure: u64,
}

impl VisibleWeights {
    fn from_text(text: &str) -> Self {
        let mut weights = Self::default();
        let Some(i) = text
            .rfind("\n(context ")
            .map(|i| i + 1)
            .or_else(|| text.starts_with("(context ").then_some(0))
        else {
            return weights;
        };
        let Ok(SExpr::List(root)) = parse(&text[i..]) else {
            return weights;
        };
        for section in &root {
            let SExpr::List(rows) = section else { continue };
            let Some(SExpr::Atom(section)) = rows.first() else {
                continue;
            };
            if !matches!(section.as_str(), "mind" | "inbox" | "observation-state") {
                continue;
            }
            for row in &rows[1..] {
                let SExpr::List(fields) = row else { continue };
                let Some(SExpr::Atom(kind)) = fields.first() else {
                    continue;
                };
                let weight = text_weight_units(&row.to_string());
                match (section.as_str(), kind.as_str()) {
                    ("mind", "frame") => {
                        if let Some(SExpr::Atom(id)) = row.get_path(&["id"]) {
                            weights.frames.insert(id.clone(), weight);
                        }
                    }
                    ("mind", "relations" | "checkpoints") => weights.mind_structure += weight,
                    ("inbox", "observation") | ("observation-state", "state") => {
                        if let Some(SExpr::Atom(id)) = row.get_path(&["ref"]) {
                            *weights.inbox.entry(id.clone()).or_default() += weight;
                        }
                    }
                    _ => {}
                }
            }
        }
        weights
    }
}

/// Attribute a complete candidate request to its visible components. The
/// Provider-observed or calibrated Prompt total is distributed by local
/// additive weights; consumers must present these component values as
/// estimates while keeping `runtime/model_usage` as the exact accounting fact.
pub fn attribute_prompt_components(
    view: &ContextView,
    messages: &[crate::llm::Message],
    tools: &[crate::llm::ToolDefinition],
    estimated_total_tokens: usize,
) -> ContextAttribution {
    #[derive(Debug)]
    struct Weighted {
        kind: String,
        id: String,
        label: String,
        weight: u64,
    }

    let mut components = Vec::<Weighted>::new();
    let system_weight = messages
        .first()
        .and_then(|message| serde_json::to_string(message).ok())
        .map(|text| text_weight_units(&text))
        .unwrap_or(0);
    components.push(Weighted {
        kind: "system".to_string(),
        id: "system-contract".to_string(),
        label: "System / VM contract".to_string(),
        weight: system_weight,
    });

    let encoded = messages
        .get(1)
        .map(model_visible_message_text)
        .unwrap_or_default();
    let weights = VisibleWeights::from_text(&encoded);
    let mut context_children_weight = weights.mind_structure;
    if weights.mind_structure > 0 {
        components.push(Weighted {
            kind: "mind_structure".into(),
            id: "mind-structure".into(),
            label: "Mind relations and checkpoints".into(),
            weight: weights.mind_structure,
        });
    }
    if let Some(rom) = &view.custom {
        for entry in &rom.entries {
            let weight = text_weight_units(&entry.canonical_sexpr);
            context_children_weight = context_children_weight.saturating_add(weight);
            components.push(Weighted {
                kind: if rom.compiler_hash == crate::context::legacy_compiler_hash() {
                    "agent_rom"
                } else {
                    "custom"
                }
                .into(),
                id: entry.entry_id.clone(),
                label: entry.key.namespace.clone(),
                weight,
            });
        }
    }
    for frame in view
        .state
        .frames
        .iter()
        .filter(|frame| !view.state.retired.contains(&frame.id))
    {
        let weight =
            weights.frames.get(&frame.id).copied().unwrap_or_else(|| {
                text_weight_units(&active_frame_representation(frame, &view.state))
            });
        context_children_weight = context_children_weight.saturating_add(weight);
        components.push(Weighted {
            kind: "frame".to_string(),
            id: frame.id.clone(),
            label: frame.id.clone(),
            weight,
        });
    }
    for observation in &view.observations {
        let weight = weights
            .inbox
            .get(&observation.reference)
            .copied()
            .unwrap_or_else(|| {
                text_weight_units(&super::render::render_inbox_observation(observation).to_string())
            });
        context_children_weight = context_children_weight.saturating_add(weight);
        components.push(Weighted {
            kind: "observation".to_string(),
            id: observation.id.clone(),
            label: observation.reference.clone(),
            weight,
        });
    }
    for projected in &view.sessions {
        // Dialogue facts from a Session are normally attributed as individual observations. This
        // measures Session catalog, identity, state, and scheduling metadata projected by the
        // runtime into Context Encoding. Stable serialization provides only relative weights and
        // does not claim to reproduce a provider template.
        let weight = serde_json::to_string(projected)
            .ok()
            .map(|text| text_weight_units(&text))
            .unwrap_or(0);
        context_children_weight = context_children_weight.saturating_add(weight);
        components.push(Weighted {
            kind: "session_projection".to_string(),
            id: projected.session.id.clone(),
            label: projected.session.title.clone(),
            weight,
        });
    }
    let encoded_context_weight = text_weight_units(&encoded);
    let context_partition_weight = encoded_context_weight.max(context_children_weight);
    components.push(Weighted {
        kind: "context_structure".to_string(),
        id: "context-structure".to_string(),
        label: "Context structure and scheduler state".to_string(),
        weight: context_partition_weight.saturating_sub(context_children_weight),
    });

    // Ephemeral attachment envelopes are not text. Attribute only the
    // residual request weight to the protocol wrapper (which already owns
    // unattributed inputs), never the Base64 length to the tool transcript.
    let text_messages = messages
        .iter()
        .filter(|m| m.name.as_deref() != Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME))
        .collect::<Vec<_>>();
    let history_weight = serde_json::to_string(text_messages.get(2..).unwrap_or_default())
        .ok()
        .map(|text| text_weight_units(&text))
        .unwrap_or(0);
    components.push(Weighted {
        kind: "tool_transcript".to_string(),
        id: view
            .activation
            .as_ref()
            .map(|activation| activation.root_turn_id.clone())
            .unwrap_or_else(|| view.active_session_id.clone()),
        label: "Current turn tool-call transcript".to_string(),
        weight: history_weight,
    });
    let tools_weight = serde_json::to_string(tools)
        .ok()
        .map(|text| text_weight_units(&text))
        .unwrap_or(0);
    components.push(Weighted {
        kind: "tool_definitions".to_string(),
        id: "tool-definitions".to_string(),
        label: "Tool definitions".to_string(),
        weight: tools_weight,
    });

    let known_weight = system_weight
        .saturating_add(context_partition_weight)
        .saturating_add(history_weight)
        .saturating_add(tools_weight);
    let complete_request_weight = serde_json::to_string(&json!({
        "messages": text_messages,
        "tools": tools,
    }))
    .ok()
    .map(|text| text_weight_units(&text))
    .unwrap_or(known_weight)
    .max(known_weight);
    let complete_request_weight = if text_messages.len() < messages.len() {
        complete_request_weight.max((estimated_total_tokens as u64).saturating_mul(4))
    } else {
        complete_request_weight
    };
    components.push(Weighted {
        kind: "request_wrapper".to_string(),
        id: "request-wrapper".to_string(),
        label: "Protocol wrapper / unattributed".to_string(),
        weight: complete_request_weight.saturating_sub(known_weight),
    });

    let total_weight_units = components
        .iter()
        .map(|component| component.weight)
        .fold(0u64, u64::saturating_add);
    let denominator = total_weight_units.max(1);
    let mut attributed = components
        .into_iter()
        .map(|component| {
            let estimated_tokens = ((estimated_total_tokens as u128)
                .saturating_mul(component.weight as u128)
                / denominator as u128) as usize;
            ContextAttributionComponent {
                kind: component.kind,
                id: component.id,
                label: component.label,
                weight_units: component.weight,
                estimated_tokens,
                share: component.weight as f64 / denominator as f64,
            }
        })
        .collect::<Vec<_>>();
    let allocated = attributed
        .iter()
        .map(|component| component.estimated_tokens)
        .sum::<usize>();
    if let Some(component) = attributed.last_mut() {
        component.estimated_tokens = component
            .estimated_tokens
            .saturating_add(estimated_total_tokens.saturating_sub(allocated));
    }
    ContextAttribution {
        estimated_total_tokens,
        total_weight_units,
        weight_algorithm: "fixed-point-char-weight-v1:ascii=1,non-ascii=4".to_string(),
        components: attributed,
    }
}

pub(in crate::orchestrator::context) fn estimate_active_frame_tokens(
    frame: &ContextFrame,
    state: &MindState,
) -> usize {
    estimate_text_tokens(&active_frame_representation(frame, state))
}

pub(in crate::orchestrator::context) fn estimate_active_mind_tokens(state: &MindState) -> usize {
    state
        .frames
        .iter()
        .filter(|frame| !state.retired.contains(&frame.id))
        .map(|frame| estimate_active_frame_tokens(frame, state))
        .sum()
}

pub(in crate::orchestrator::context) fn estimate_observation_event_tokens(
    event: &Event,
    config: &OrchestratorConfig,
) -> usize {
    if let Some(message) = event
        .payload
        .get("io_message")
        .cloned()
        .and_then(|value| serde_json::from_value::<crate::session_io::Message>(value).ok())
    {
        return estimate_text_tokens(&message.content.expression().to_string()) + 128;
    }
    if let Some(io) =
        event.payload.get("session_io").cloned().and_then(|value| {
            serde_json::from_value::<crate::session_io::AcceptedInput>(value).ok()
        })
    {
        return estimate_text_tokens(&io.request.message.content.expression().to_string()) + 128;
    }
    let text = event_text(event);
    let (preview, _) = preview_text(
        &text,
        tool_budget::preview_limit(event, config.observation_preview_chars),
    );
    estimate_text_tokens(&format!(
        "(observation (ref {}) (kind {}) (topic {}) (actor {}) (preview {}))",
        event.id, event.event_type, event.topic, event.actor, preview
    ))
}

pub(in crate::orchestrator::context) fn context_transaction_token_effect(
    current: &MindState,
    next: &MindState,
    referenced_observations: &[Event],
    config: &OrchestratorConfig,
) -> ContextTokenEffect {
    let referenced_cost = |state: &MindState| {
        referenced_observations
            .iter()
            .filter(|event| !state.retired.contains(&event.id))
            .map(|event| estimate_observation_event_tokens(event, config))
            .sum::<usize>()
    };
    let estimated_before = estimate_active_mind_tokens(current) + referenced_cost(current);
    let estimated_after = estimate_active_mind_tokens(next) + referenced_cost(next);
    let estimated_eventual_relief = next
        .retiring
        .keys()
        .filter(|id| !current.retiring.contains_key(*id))
        .filter_map(|id| next.frames.iter().find(|frame| &frame.id == id))
        .map(|frame| estimate_active_frame_tokens(frame, next))
        .sum();
    ContextTokenEffect {
        accounting: "local-unified-estimate".to_string(),
        scope: "active-mind-plus-referenced-observations".to_string(),
        estimated_before,
        estimated_after,
        estimated_immediate_relief: estimated_before.saturating_sub(estimated_after),
        estimated_eventual_relief,
    }
}

pub(in crate::orchestrator::context) fn attach_context_change_token_effects(
    changes: &mut [ContextChange],
    current: &MindState,
    next: &MindState,
    referenced_observations: &[Event],
    config: &OrchestratorConfig,
) {
    let observation_costs = referenced_observations
        .iter()
        .map(|event| {
            (
                event.id.as_str(),
                estimate_observation_event_tokens(event, config),
            )
        })
        .collect::<HashMap<_, _>>();

    let active_cost = |state: &MindState, target: &str| -> Option<usize> {
        if let Some(cost) = observation_costs.get(target) {
            return Some(if state.retired.contains(target) {
                0
            } else {
                *cost
            });
        }
        state
            .frames
            .iter()
            .find(|frame| frame.id == target)
            .map(|frame| {
                if state.retired.contains(target) {
                    0
                } else {
                    estimate_active_frame_tokens(frame, state)
                }
            })
    };

    for change in changes {
        let Some(before) = active_cost(current, &change.target) else {
            continue;
        };
        let after = active_cost(next, &change.target).unwrap_or(0);
        let eventual = if next.retiring.contains_key(&change.target) {
            after
        } else {
            0
        };
        change.token_effect = Some(ContextChangeTokenEffect {
            accounting: "local-unified-estimate".to_string(),
            estimated_active_before: before,
            estimated_active_after: after,
            estimated_immediate_relief: before.saturating_sub(after),
            estimated_eventual_relief: eventual,
        });
    }
}

pub(in crate::orchestrator::context) fn canonical_body(expr: &SExpr) -> Result<String, String> {
    let body = expr.to_string();
    parse(&body).map_err(|error| {
        format!(
            "frame body cannot be parsed in a stable round trip: {}",
            error
        )
    })?;
    Ok(body)
}

pub(in crate::orchestrator::context) fn parse_sources(expr: &SExpr) -> Result<Vec<String>, String> {
    let list = as_list(expr, "from")?;
    expect_head(list, "from")?;
    if list.len() < 2 {
        return Err("(from ...) requires at least one source ID".to_string());
    }
    list.iter()
        .skip(1)
        .map(|item| validated_id(as_atom(item, "source id")?).map(ToOwned::to_owned))
        .collect()
}

pub(in crate::orchestrator::context) fn ensure_sources_exist(
    state: &MindState,
    observation_ids: &HashSet<String>,
    sources: &[String],
) -> Result<(), String> {
    for source in sources {
        ensure_known(state, observation_ids, source)?;
    }
    Ok(())
}

pub(in crate::orchestrator::context) fn ensure_known(
    state: &MindState,
    observation_ids: &HashSet<String>,
    id: &str,
) -> Result<(), String> {
    if state.frames.iter().any(|frame| frame.id == id) || observation_ids.contains(id) {
        Ok(())
    } else {
        Err(format!("Context reference '{}' does not exist", id))
    }
}

pub(in crate::orchestrator::context) fn ensure_unknown(
    state: &MindState,
    observation_ids: &HashSet<String>,
    id: &str,
) -> Result<(), String> {
    if state.frames.iter().any(|frame| frame.id == id)
        || state
            .checkpoints
            .iter()
            .any(|checkpoint| checkpoint.id == id)
        || observation_ids.contains(id)
    {
        Err(format!(
            "Context ID '{}' already exists and cannot be created, derived, or checkpointed again",
            id
        ))
    } else {
        Ok(())
    }
}

pub(in crate::orchestrator::context) fn validated_id(id: &str) -> Result<&str, String> {
    if id.is_empty() || id.len() > 512 {
        return Err("Context ID length must be between 1 and 512 bytes".to_string());
    }
    if !id
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.'))
    {
        return Err(format!(
            "Context ID '{}' contains invalid characters; only letters, digits, -, _, :, and . are allowed",
            id
        ));
    }
    Ok(id)
}

pub(in crate::orchestrator::context) fn change(
    operation: &str,
    target: &str,
    detail: Option<String>,
) -> ContextChange {
    ContextChange {
        operation: operation.to_string(),
        target: target.to_string(),
        detail,
        token_effect: None,
    }
}

pub(in crate::orchestrator::context) fn as_list<'a>(
    expr: &'a SExpr,
    label: &str,
) -> Result<&'a [SExpr], String> {
    match expr {
        SExpr::List(items) => Ok(items),
        _ => Err(format!("{} must be an SExpr List", label)),
    }
}

pub(in crate::orchestrator::context) fn as_atom<'a>(
    expr: &'a SExpr,
    label: &str,
) -> Result<&'a str, String> {
    match expr {
        SExpr::Atom(value) => Ok(value),
        _ => Err(format!("{} must be an Atom", label)),
    }
}

pub(in crate::orchestrator::context) fn atom_at<'a>(
    items: &'a [SExpr],
    index: usize,
    label: &str,
) -> Result<&'a str, String> {
    items
        .get(index)
        .ok_or_else(|| format!("missing {}", label))
        .and_then(|item| as_atom(item, label))
}

pub(in crate::orchestrator::context) fn expect_head(
    items: &[SExpr],
    expected: &str,
) -> Result<(), String> {
    let actual = atom_at(items, 0, "list head")?;
    if actual == expected {
        Ok(())
    } else {
        Err(format!("expected '{}', got '{}'", expected, actual))
    }
}

pub(in crate::orchestrator::context) fn require_len(
    items: &[SExpr],
    expected: usize,
    usage: &str,
) -> Result<(), String> {
    if items.len() == expected {
        Ok(())
    } else {
        Err(format!("invalid form; expected {}", usage))
    }
}

pub(in crate::orchestrator::context) fn require_min_len(
    items: &[SExpr],
    expected: usize,
    usage: &str,
) -> Result<(), String> {
    if items.len() >= expected {
        Ok(())
    } else {
        Err(format!("invalid form; expected {}", usage))
    }
}

pub(in crate::orchestrator::context) fn atom(value: impl ToString) -> SExpr {
    SExpr::Atom(value.to_string())
}

pub(in crate::orchestrator::context) fn pair(key: &str, value: SExpr) -> SExpr {
    SExpr::List(vec![atom(key), value])
}

pub(in crate::orchestrator::context) fn list(key: &str, values: Vec<SExpr>) -> SExpr {
    let mut items = Vec::with_capacity(values.len() + 1);
    items.push(atom(key));
    items.extend(values);
    SExpr::List(items)
}

#[test]
fn visible_weights_measure_content_and_direct_fields_only() {
    let w = VisibleWeights::from_text("instruction (context example)\n(context (inbox (observation (ref @e9) (body (mind (frame (id spoof))))) (observation (ref @e8))) (observation-state (state (ref @e9) (protected true))) (mind (frame (id real) (v1 7)) (relations (relation t))))");
    assert_eq!(w.frames.len(), 1);
    assert!(w.frames.contains_key("real"));
    assert!(w.mind_structure > 0);
    assert!(w.inbox["@e9"] > w.inbox["@e8"] + 40);
}
