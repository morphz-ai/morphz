use super::*;

pub(in crate::orchestrator::context) fn replay_context_transaction_event(
    state: &MindState,
    event: &Event,
    observation_origins: &HashMap<String, ContextSourceOrigin>,
) -> Result<MindState, String> {
    replay_with_proof(state, event, observation_origins, None).map(|(state, _)| state)
}

/// Version reads already hold the native commitment of this exact immutable
/// predecessor. Advance it with the same protocol as a native Mind commit.
/// General replay (no proof) retains its legacy hash compatibility.
pub(super) fn replay_with_proof(
    state: &MindState,
    event: &Event,
    observation_origins: &HashMap<String, ContextSourceOrigin>,
    proof: Option<&crate::context_store::ContextStateCommitment>,
) -> Result<
    (
        MindState,
        Option<crate::context_store::ContextStateCommitment>,
    ),
    String,
> {
    let transaction = event
        .payload
        .get("transaction")
        .and_then(|value| value.as_str())
        .ok_or_else(|| format!("Context transaction '{}' is missing transaction", event.id))?;
    let parsed = parse_transaction(transaction).map_err(|error| {
        format!(
            "failed to replay Context transaction '{}': {}",
            event.id, error
        )
    })?;
    if let Some(recorded_before_hash) = event
        .payload
        .get("before_hash")
        .and_then(|value| value.as_str())
    {
        let matches = match proof {
            Some(previous) => {
                previous.state_hash() == recorded_before_hash
                    || mind_state_hash_matches_legacy(state, recorded_before_hash)?
            }
            None => mind_state_hash_matches(state, recorded_before_hash)?,
        };
        if !matches {
            return Err(format!(
                "Context transaction '{}' has a mismatched before_hash",
                event.id
            ));
        }
    }
    let retirement_policy = if event
        .payload
        .get("frame_retirement_policy")
        .and_then(|value| value.as_str())
        == Some("cognitive-cooling-v1")
    {
        FrameRetirementPolicy::cognitive(
            event
                .payload
                .get("cognitive_tick")
                .and_then(|value| value.as_u64())
                .ok_or_else(|| {
                    format!(
                        "Context transaction '{}' is missing cognitive_tick",
                        event.id
                    )
                })?,
            event
                .payload
                .get("frame_retirement_cooling_ticks")
                .and_then(|value| value.as_u64())
                .ok_or_else(|| {
                    format!(
                        "Context transaction '{}' is missing frame_retirement_cooling_ticks",
                        event.id
                    )
                })?,
        )
    } else {
        FrameRetirementPolicy::legacy_immediate()
    };
    let observation_ids = observation_origins.keys().cloned().collect::<HashSet<_>>();
    let provenance_enabled = event
        .payload
        .get("frame_provenance_version")
        .and_then(|value| value.as_u64())
        == Some(1);
    let formation = FrameFormationContext {
        enabled: provenance_enabled,
        formed_principal_id: event_principal(event),
        formed_session_id: event_session(event),
        observation_origins: Some(observation_origins),
    };
    let mutation_clocks_enabled = event
        .payload
        .get("mutation_clocks_version")
        .and_then(|value| value.as_u64())
        == Some(1);
    let (candidate, replayed_changes) = apply_parsed_transaction_with_policy_and_provenance(
        state,
        &parsed,
        &observation_ids,
        retirement_policy,
        &formation,
        mutation_clocks_enabled,
    )
    .map_err(|error| {
        format!(
            "deterministic replay of Context transaction '{}' failed: {}",
            event.id, error
        )
    })?;

    let next = proof.map(|p| p.advance(state, &candidate)).transpose()?;
    match event
        .payload
        .get("after_hash")
        .and_then(|value| value.as_str())
    {
        Some(recorded_after_hash)
            if match &next {
                Some(advanced) => advanced.state_hash() != recorded_after_hash,
                None => !mind_state_hash_matches(&candidate, recorded_after_hash)?,
            } =>
        {
            return Err(format!(
                "Context transaction '{}' has a mismatched after_hash",
                event.id
            ));
        }
        None if !event.payload.contains_key("state_after") => {
            return Err(format!(
                "Context transaction '{}' is missing both after_hash and legacy state_after",
                event.id
            ));
        }
        _ => {}
    }
    if let Some(recorded_state) = event.payload.get("state_after") {
        let recorded_state: MindState =
            serde_json::from_value(recorded_state.clone()).map_err(|error| {
                format!(
                    "Context transaction '{}' has corrupt state: {}",
                    event.id, error
                )
            })?;
        if recorded_state != candidate {
            return Err(format!(
                "Context transaction '{}' state_after does not match SExpr replay: {}",
                event.id,
                mind_state_mismatch(&recorded_state, &candidate)
            ));
        }
    }
    if let Some(recorded_changes) = event.payload.get("changes") {
        let recorded_changes: Vec<ContextChange> = serde_json::from_value(recorded_changes.clone())
            .map_err(|error| {
                format!(
                    "Context transaction '{}' has a corrupt Diff: {}",
                    event.id, error
                )
            })?;
        // Per-item Token effects are receipt annotations calculated from the
        // actually rendered observation/Frame blocks. They do not participate
        // in Mind state transition replay, whose input deliberately contains
        // only stable Context IDs. Validate the semantic Diff here; Projection
        // hashes independently fence the resulting state.
        if recorded_changes.len() != replayed_changes.len()
            || recorded_changes
                .iter()
                .zip(&replayed_changes)
                .any(|(recorded, replayed)| {
                    recorded.operation != replayed.operation
                        || recorded.target != replayed.target
                        || recorded.detail != replayed.detail
                })
        {
            return Err(format!(
                "Context transaction '{}' Diff does not match SExpr replay",
                event.id
            ));
        }
    }
    Ok((candidate, next))
}

pub(in crate::orchestrator::context) fn load_mind_from_events(
    events: &[Event],
) -> Result<MindState, String> {
    let mut state = MindState::default();
    let mut observation_origins = HashMap::new();
    let mut seed_seen = false;
    for event in events {
        if is_observation(event) {
            observation_origins.insert(
                event.id.clone(),
                ContextSourceOrigin {
                    principal_id: event_principal(event).map(ToOwned::to_owned),
                    session_id: event_session(event).map(ToOwned::to_owned),
                },
            );
            continue;
        }
        if event.event_type == TYPE_CONTEXT_SEED
            && event.topic == "runtime/context_seeded"
            && event.actor == "System-ContextSeed"
        {
            if seed_seen || state != MindState::default() || !observation_origins.is_empty() {
                return Err(format!(
                    "Context Seed '{}' is not the target Context's unique Genesis Event",
                    event.id
                ));
            }
            // A rewind is a new genesis, not a second serialized copy of
            // the original Context. Its local event aliases are already final.
            if matches!(
                event.payload.get("projection").and_then(|v| v.as_str()),
                Some(cognitive_version::rewind::PROJECTION | cognitive_version::ordinary::NORMAL)
            ) {
                state = cognitive_version::rewind::replay(event)?;
                seed_seen = true;
                continue;
            }
            let source_state: MindState = serde_json::from_value(
                event
                    .payload
                    .get("source_state")
                    .ok_or_else(|| format!("Context Seed '{}' is missing source_state", event.id))?
                    .clone(),
            )
            .map_err(|error| {
                format!(
                    "Context Seed '{}' has corrupt source state: {error}",
                    event.id
                )
            })?;
            let recorded_state: MindState = serde_json::from_value(
                event
                    .payload
                    .get("state_after")
                    .ok_or_else(|| format!("Context Seed '{}' is missing state_after", event.id))?
                    .clone(),
            )
            .map_err(|error| {
                format!(
                    "Context Seed '{}' has corrupt projected state: {error}",
                    event.id
                )
            })?;
            let mut projected = project_mind_seed(&source_state);
            // A selected-session seed may also protect local observation IDs.
            // Derive them from the actual imported records, never from state_after.
            if recorded_state.protected != projected.protected {
                let target = event
                    .payload
                    .get("context_id")
                    .and_then(|v| v.as_str())
                    .ok_or("missing seed target")?;
                let source = event
                    .payload
                    .get("source_context_id")
                    .and_then(|v| v.as_str())
                    .ok_or("missing seed source")?;
                let prefix = format!("context_projection_{target}_");
                let mut seen = HashSet::new();
                for imported in events.iter().skip(1).filter(|e| {
                    e.topic == "context/projected_observation"
                        && e.actor == "System-ContextProjection"
                        && e.payload.get("projection").and_then(|v| v.as_str())
                            == Some("selected_session")
                }) {
                    let id = imported
                        .payload
                        .get("source_event_id")
                        .and_then(|v| v.as_str())
                        .ok_or("missing projection origin")?;
                    if !source_state.protected.contains(id) {
                        continue;
                    }
                    if imported.payload.get("context_id").and_then(|v| v.as_str()) != Some(target)
                        || imported
                            .payload
                            .get("source_context_id")
                            .and_then(|v| v.as_str())
                            != Some(source)
                        || source_state.retired.contains(id)
                        || !imported
                            .id
                            .strip_prefix(&prefix)
                            .and_then(|s| s.split_once('_'))
                            .is_some_and(|(n, i)| {
                                n.parse::<u64>().is_ok() && i.parse::<usize>().is_ok()
                            })
                        || !seen.insert(id)
                        || !projected.protected.insert(imported.id.clone())
                    {
                        return Err("invalid protected observation projection".into());
                    }
                }
            }
            if recorded_state != projected {
                return Err(format!(
                    "Context Seed '{}' state_after does not match the mind_snapshot projection: {}",
                    event.id,
                    mind_state_mismatch(&recorded_state, &projected)
                ));
            }
            let recorded_snapshot_hash = event
                .payload
                .get("snapshot_hash")
                .and_then(|value| value.as_str());
            let recorded_projected_hash = event
                .payload
                .get("projected_hash")
                .and_then(|value| value.as_str());
            let snapshot_hash_valid = match recorded_snapshot_hash {
                Some(hash) => mind_state_hash_matches(&source_state, hash)?,
                None => false,
            };
            let projected_hash_valid = match recorded_projected_hash {
                Some(hash) => mind_state_hash_matches(&projected, hash)?,
                None => false,
            };
            if !snapshot_hash_valid || !projected_hash_valid {
                return Err(format!(
                    "Context Seed '{}' has a mismatched Snapshot Hash",
                    event.id
                ));
            }
            state = projected;
            seed_seen = true;
            continue;
        }
        if event.event_type != TYPE_CONTEXT_TRANSACTION
            || event.topic != "chat/context_tx_committed"
            || event.actor != "Agent-Context"
        {
            continue;
        }

        state = replay_context_transaction_event(&state, event, &observation_origins)?;
    }
    Ok(state)
}

pub(in crate::orchestrator::context) fn mind_state_mismatch(
    recorded: &MindState,
    replayed: &MindState,
) -> String {
    if recorded.version != replayed.version {
        return format!(
            "version recorded={} replayed={}",
            recorded.version, replayed.version
        );
    }
    if recorded.frames != replayed.frames {
        let differing_index = recorded
            .frames
            .iter()
            .zip(&replayed.frames)
            .position(|(left, right)| left != right);
        return match differing_index {
            Some(index) => format!(
                "frame[{index}] recorded={:?} replayed={:?}",
                recorded.frames[index], replayed.frames[index]
            ),
            None => format!(
                "frames length recorded={} replayed={}",
                recorded.frames.len(),
                replayed.frames.len()
            ),
        };
    }
    if recorded.relations != replayed.relations {
        return format!(
            "relations recorded={:?} replayed={:?}",
            recorded.relations, replayed.relations
        );
    }
    if recorded.retired != replayed.retired {
        return format!(
            "retired recorded_only={:?} replayed_only={:?}",
            recorded
                .retired
                .difference(&replayed.retired)
                .collect::<Vec<_>>(),
            replayed
                .retired
                .difference(&recorded.retired)
                .collect::<Vec<_>>()
        );
    }
    if recorded.protected != replayed.protected {
        return format!(
            "protected recorded_only={:?} replayed_only={:?}",
            recorded
                .protected
                .difference(&replayed.protected)
                .collect::<Vec<_>>(),
            replayed
                .protected
                .difference(&recorded.protected)
                .collect::<Vec<_>>()
        );
    }
    if recorded.checkpoints != replayed.checkpoints {
        return format!(
            "checkpoints recorded={:?} replayed={:?}",
            recorded.checkpoints, replayed.checkpoints
        );
    }
    "unknown field mismatch".to_string()
}

pub(in crate::orchestrator::context) fn observation_ids(events: &[Event]) -> HashSet<String> {
    events
        .iter()
        .filter(|event| is_observation(event))
        .map(|event| event.id.clone())
        .collect()
}

pub(in crate::orchestrator::context) fn observation_origins(
    events: &[Event],
) -> HashMap<String, ContextSourceOrigin> {
    events
        .iter()
        .filter(|event| is_observation(event))
        .map(|event| {
            (
                event.id.clone(),
                ContextSourceOrigin {
                    principal_id: event_principal(event).map(ToOwned::to_owned),
                    session_id: event_session(event).map(ToOwned::to_owned),
                },
            )
        })
        .collect()
}

pub(in crate::orchestrator::context) fn is_observation(event: &Event) -> bool {
    crate::event::is_context_observation(event)
}

pub(in crate::orchestrator::context) fn context_wide_observation_allowed(event: &Event) -> bool {
    event.topic == "chat/context_observation"
        && event
            .payload
            .get("context_wide")
            .and_then(|value| value.as_bool())
            == Some(true)
}

pub(in crate::orchestrator::context) fn event_belongs_to_activation(
    event: &Event,
    activation: &ThreadActivationRecord,
) -> bool {
    event.id == activation.root_turn_id
        || event.id == activation.trigger_event_id
        || event
            .payload
            .get("activation_id")
            .and_then(|value| value.as_str())
            == Some(activation.id.as_str())
        || event
            .payload
            .get("root_turn_id")
            .and_then(|value| value.as_str())
            == Some(activation.root_turn_id.as_str())
}

const UNAVAILABLE_PREVIEW: &str = "[event unavailable]";

impl ConcurrentActivationView {
    pub(crate) fn is_scheduler_metadata_only(&self) -> bool {
        self.root_preview == UNAVAILABLE_PREVIEW && self.pending_tools.is_empty()
    }
}

pub(in crate::orchestrator::context) fn bounded_event_preview(
    event: Option<&Event>,
    max_chars: usize,
) -> String {
    event.map_or_else(
        || UNAVAILABLE_PREVIEW.to_string(),
        |event| preview_text(&event_text(event), max_chars).0,
    )
}

pub(in crate::orchestrator::context) fn dialogue_input_batch_preview(
    effective_root: Option<&Event>,
    signals: &[ThreadSignalRecord],
    events: &[Event],
) -> String {
    let inputs = signals
        .iter()
        .filter(|signal| signal.kind == "chat/user_message")
        .filter_map(|signal| {
            events
                .iter()
                .find(|event| event.id == signal.event_id)
                .map(|event| (signal, event))
        })
        .collect::<Vec<_>>();

    if inputs.len() <= 1 {
        return bounded_event_preview(
            inputs.first().map(|(_, event)| *event).or(effective_root),
            1_200,
        );
    }

    inputs
        .iter()
        .enumerate()
        .map(|(index, (signal, event))| {
            format!(
                "[input {} · event {} · sequence {}]\n{}",
                index + 1,
                signal.event_id,
                signal.sequence,
                bounded_event_preview(Some(*event), 1_200)
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub(in crate::orchestrator::context) fn activation_focus(
    activation: &ThreadActivationRecord,
    signals: &[ThreadSignalRecord],
    events: &[Event],
    thread: Option<&ThreadRecord>,
    exact_root: Option<&Event>,
    exact_trigger: Option<&Event>,
) -> ActivationFocus {
    let root = exact_root.or_else(|| {
        events
            .iter()
            .find(|event| event.id == activation.root_turn_id)
    });
    let trigger = exact_trigger.or_else(|| {
        events
            .iter()
            .find(|event| event.id == activation.trigger_event_id)
    });
    let effective_root = root.or(trigger);
    let principal_first_seen_in_context = effective_root.is_some_and(|event| {
        event
            .payload
            .get("principal_first_seen_in_context")
            .and_then(|value| value.as_bool())
            == Some(true)
    });
    let principal_encounter_id = effective_root
        .and_then(|event| event.payload.get("principal_encounter_id"))
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned);
    let objective_id = root
        .and_then(|event| event.payload.get("objective_id"))
        .and_then(|value| value.as_str())
        .or_else(|| {
            trigger
                .and_then(|event| event.payload.get("objective_id"))
                .and_then(|value| value.as_str())
        })
        .map(ToOwned::to_owned);
    let objective_evaluation_id = root
        .and_then(|event| event.payload.get("objective_evaluation_id"))
        .and_then(|value| value.as_str())
        .or_else(|| {
            trigger
                .and_then(|event| event.payload.get("objective_evaluation_id"))
                .and_then(|value| value.as_str())
        })
        .map(ToOwned::to_owned);
    let root_kind = effective_root
        .map(|event| event.topic.clone())
        .unwrap_or_else(|| activation.trigger_kind.clone());
    let thread_kind = if objective_id.is_some() {
        "execution"
    } else if root_kind == "chat/thread_completion_ready" {
        "delivery"
    } else if root_kind == "chat/user_message"
        && !causal_root_has_physical_tool_plan(&activation.root_turn_id, events)
    {
        "dialogue_turn"
    } else {
        "execution"
    };
    let root_input_format = effective_root
        .and_then(|event| event.payload.get("session_io"))
        .and_then(|io| io.get("request"))
        .and_then(|request| request.get("message"))
        .and_then(|message| message.get("format"))
        .cloned()
        .and_then(|format| serde_json::from_value(format).ok());
    let root_preview = if root_input_format.is_some() {
        String::new()
    } else if root_kind == "chat/user_message" {
        dialogue_input_batch_preview(effective_root, signals, events)
    } else if root_kind == "chat/infer_request"
        && thread.is_some_and(|thread| thread.executor_kind == "plan_infer")
        && effective_root.is_some_and(|event| event.event_type == TYPE_INFER_REQUEST)
    {
        // Executable BODY and explicit lexical captures are inputs, not an
        // observation summary. A pure infer has no recall tool with which to
        // recover a clipped middle. Preserve them in full; physical request
        // budgeting must reject an oversized evaluation instead of changing
        // its program or losing its evidence.
        event_text(effective_root.unwrap())
    } else {
        bounded_event_preview(effective_root, 1_200)
    };
    let trigger_fallback_preview = trigger
        .filter(|event| event.event_type == TYPE_TOOL_OUTPUT)
        .map(|event| bounded_event_preview(Some(event), 800));
    ActivationFocus {
        activation_id: activation.id.clone(),
        thread_id: thread.map(|thread| thread.id.clone()),
        session_id: activation.session_id.clone(),
        principal_id: activation
            .initiating_principal_id
            .clone()
            .or_else(|| trigger.and_then(event_principal).map(ToOwned::to_owned))
            .or_else(|| root.and_then(event_principal).map(ToOwned::to_owned)),
        principal_first_seen_in_context,
        principal_encounter_id,
        root_turn_id: activation.root_turn_id.clone(),
        root_event_id: effective_root
            .map(|event| event.id.clone())
            .unwrap_or_else(|| activation.trigger_event_id.clone()),
        thread_kind: thread_kind.to_string(),
        root_kind,
        root_preview,
        root_input_format,
        trigger_event_id: activation.trigger_event_id.clone(),
        trigger_kind: activation.trigger_kind.clone(),
        trigger_preview: if trigger.is_some_and(|event| event.event_type == TYPE_TOOL_OUTPUT) {
            "[result delivered through the standard function-call transcript]".to_string()
        } else {
            bounded_event_preview(trigger, 800)
        },
        trigger_fallback_preview,
        signal_batch: signals
            .iter()
            .map(|signal| ActivationSignalFocus {
                event_id: signal.event_id.clone(),
                kind: signal.kind.clone(),
                sequence: signal.sequence,
            })
            .collect(),
        objective_id,
        objective_evaluation_id,
        supervisor_kind: thread
            .map(|thread| thread.supervision.supervisor_kind.as_str().to_string())
            .unwrap_or_else(|| "unknown".to_string()),
        supervisor_id: thread.and_then(|thread| thread.supervision.supervisor_id.clone()),
        model_alias: activation.model_alias.clone(),
    }
}

pub(in crate::orchestrator::context) fn activation_thread_kind(
    evaluation: &ActivationFocus,
) -> &'static str {
    match evaluation.thread_kind.as_str() {
        "execution" => "execution",
        "delivery" => "delivery",
        _ => "dialogue_turn",
    }
}

pub(in crate::orchestrator::context) fn causal_root_has_physical_tool_plan(
    root_turn_id: &str,
    events: &[Event],
) -> bool {
    events.iter().any(|event| {
        if event
            .payload
            .get("root_turn_id")
            .and_then(|value| value.as_str())
            != Some(root_turn_id)
        {
            return false;
        }
        let calls = if event.topic == "chat/assistant_call" {
            event.payload.get("tool_calls")
        } else if event.topic == "runtime/tool_calls_selected" {
            event.payload.get("calls")
        } else {
            None
        };
        calls
            .and_then(|value| value.as_array())
            .is_some_and(|calls| {
                calls.iter().any(|call| {
                    let name = call
                        .get("name")
                        .and_then(|value| value.as_str())
                        .or_else(|| {
                            call.get("function")
                                .and_then(|value| value.get("name"))
                                .and_then(|value| value.as_str())
                        });
                    name.is_some_and(|name| name != "context_tx" && name != "no_reply")
                })
            })
    })
}

pub(in crate::orchestrator::context) fn pending_tool_names(
    activation: &ThreadActivationRecord,
    events: &[Event],
) -> Vec<String> {
    let delivered = events
        .iter()
        .filter(|event| event.event_type == TYPE_TOOL_OUTPUT)
        .filter(|event| event_belongs_to_activation(event, activation))
        .filter_map(|event| {
            event
                .payload
                .get("tool_call_id")
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned)
        })
        .collect::<HashSet<_>>();
    let mut pending = Vec::new();
    for event in events
        .iter()
        .filter(|event| event.topic == "chat/assistant_call")
        .filter(|event| event_belongs_to_activation(event, activation))
    {
        let Some(calls) = event
            .payload
            .get("continuation_tool_calls")
            .or_else(|| event.payload.get("transcript_tool_calls"))
            .or_else(|| event.payload.get("tool_calls"))
        else {
            continue;
        };
        let Ok(calls) = serde_json::from_value::<Vec<crate::llm::ToolCall>>(calls.clone()) else {
            continue;
        };
        for call in calls {
            if !delivered.contains(&call.id) {
                pending.push(call.function.name);
            }
        }
    }
    pending.sort();
    pending.dedup();
    pending
}

pub(in crate::orchestrator::context) fn concurrent_activation_view(
    activation: &ThreadActivationRecord,
    events: &[Event],
) -> ConcurrentActivationView {
    let root = events
        .iter()
        .find(|event| event.id == activation.root_turn_id);
    let focus = activation_focus(activation, &[], events, None, root, None);
    let thread_kind = activation_thread_kind(&focus).to_string();
    let thread_id = match thread_kind.as_str() {
        "dialogue_turn" => activation.session_id.clone(),
        _ => activation.root_turn_id.clone(),
    };
    ConcurrentActivationView {
        activation_id: activation.id.clone(),
        session_id: activation.session_id.clone(),
        root_turn_id: activation.root_turn_id.clone(),
        thread_kind,
        thread_id,
        status: activation.status.as_str().to_string(),
        root_preview: bounded_event_preview(root, 500),
        pending_tools: pending_tool_names(activation, events),
    }
}

pub(in crate::orchestrator::context) fn event_visible_at_causal_frontier(
    event: &Event,
    activation: &ThreadActivationRecord,
    root_sequence: u64,
) -> bool {
    if event_belongs_to_activation(event, activation) {
        return true;
    }
    event
        .sequence
        .is_some_and(|sequence| sequence <= root_sequence)
}

pub(in crate::orchestrator::context) fn event_session(event: &Event) -> Option<&str> {
    event
        .payload
        .get("session_id")
        .and_then(|value| value.as_str())
}

pub(in crate::orchestrator::context) fn event_principal(event: &Event) -> Option<&str> {
    event
        .payload
        .get("principal_id")
        .and_then(|value| value.as_str())
}

pub(in crate::orchestrator::context) fn event_text(event: &Event) -> String {
    render_event_text(event, false)
}

/// Recall and search keep the original source text and character offsets.
pub(super) fn observation_text(event: &Event) -> String {
    render_event_text(event, true)
}

fn render_event_text(event: &Event, for_model: bool) -> String {
    // Recall previews are display-only. Full/Delta Context uses the typed
    // renderer above, while recall/search must still see all original values.
    if let Some(message) = crate::session_io::event_message(event) {
        return message.wire_data().json();
    }
    if event.topic == "chat/spawn" {
        if let Some(delegation) = event
            .payload
            .get("delegation")
            .and_then(|value| value.as_str())
        {
            return delegation.to_string();
        }
    }
    let text = event
        .payload
        .get("text")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    if event.event_type == TYPE_SESSION_SIGNAL && !text.is_empty() {
        let source_session_id = event
            .payload
            .get("source_session_id")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown-session");
        let source_context_id = event
            .payload
            .get("source_context_id")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown-context");
        let correlation_id = event
            .payload
            .get("correlation_id")
            .and_then(|value| value.as_str())
            .unwrap_or(&event.id);
        return format!(
            "[internal Session Signal from {source_session_id} in {source_context_id}; correlation {correlation_id}]\n{text}"
        );
    }
    let references = event
        .payload
        .get("references")
        .and_then(|value| value.as_array())
        .filter(|references| !references.is_empty());
    let attachments = event
        .payload
        .get("attachments")
        .and_then(|value| value.as_array())
        .filter(|attachments| !attachments.is_empty());
    let mut verified_blocks = Vec::new();
    if let Some(references) = references {
        verified_blocks.push(format!(
            "[Runtime-verified Session references; identities only, no target transcript or Mind was imported]\n{}",
            serde_json::Value::Array(references.clone())
        ));
    }
    if let Some(attachments) = attachments {
        let references = crate::model_input::public_attachment_references(attachments, &event.id);
        verified_blocks.push(format!(
            "[Runtime-managed message attachments; pass the uri to native read in this Session to inspect the original by format, for example a PDF page, image crop or video timestamp. Use transfer only when an authorized target needs a copy; an existing workspace_path is a writable copy, not the original. No attachment content was pre-extracted.]\n{}",
            serde_json::Value::Array(references)
        ));
    }
    if !verified_blocks.is_empty() {
        let verified = verified_blocks.join("\n\n");
        return if text.is_empty() {
            verified
        } else {
            format!("{text}\n\n{verified}")
        };
    }
    if !text.is_empty() {
        return text.to_string();
    }
    event
        .payload
        .get("tool_calls")
        .map(|calls| {
            if for_model
                && event.event_type == crate::event::TYPE_AGENT_CALL
                && event.topic == "chat/assistant_call"
            {
                let mut projected = calls.clone();
                crate::llm::project_tool_calls(&mut projected);
                projected.to_string()
            } else {
                calls.to_string()
            }
        })
        .unwrap_or_else(|| "[event has no text payload]".to_string())
}

pub(in crate::orchestrator::context) fn is_full_recall_chunk(event: &Event, text: &str) -> bool {
    event
        .payload
        .get("tool_name")
        .and_then(|value| value.as_str())
        == Some("recall")
        && serde_json::from_str::<serde_json::Value>(text)
            .ok()
            .is_some_and(|value| {
                value
                    .get("context_delivery")
                    .and_then(|marker| marker.as_str())
                    == Some("full-event-chunk")
            })
}

pub(in crate::orchestrator::context) fn preview_text(
    text: &str,
    max_chars: usize,
) -> (String, bool) {
    bounded_maintenance_preview(text, max_chars)
}

/// The complete preview, including its marker, fits the declared bound. Both
/// ordinary disclosure and critical recovery must not accumulate an extra
/// marker allowance for each observation.
pub(in crate::orchestrator::context) fn bounded_maintenance_preview(
    text: &str,
    max_chars: usize,
) -> (String, bool) {
    let total = text.chars().count();
    if total <= max_chars {
        return (text.to_string(), false);
    }
    if max_chars == 0 {
        return (String::new(), true);
    }
    let marker =
        format!("\n...[original text has {total} characters; use recall with this ref]...\n");
    let marker_chars = marker.chars().count();
    if marker_chars >= max_chars {
        return (text.chars().take(max_chars).collect(), true);
    }
    let content_budget = max_chars - marker_chars;
    let head_chars = content_budget / 2;
    let tail_chars = content_budget - head_chars;
    let head = text.chars().take(head_chars).collect::<String>();
    let tail = text
        .chars()
        .rev()
        .take(tail_chars)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    (format!("{head}{marker}{tail}"), true)
}

pub(in crate::orchestrator::context) fn estimate_text_tokens(text: &str) -> usize {
    let (ascii, non_ascii) = text.chars().fold((0usize, 0usize), |counts, ch| {
        if ch.is_ascii() {
            (counts.0 + 1, counts.1)
        } else {
            (counts.0, counts.1 + 1)
        }
    });
    ascii.saturating_add(3) / 4 + non_ascii
}

/// Stable fixed-point text weight used only for relative Prompt attribution.
/// One ASCII character is one unit and one non-ASCII character is four units;
/// unlike per-component token rounding, the weights remain additive.
pub(in crate::orchestrator::context) fn text_weight_units(text: &str) -> u64 {
    text.chars().fold(0u64, |weight, ch| {
        weight.saturating_add(if ch.is_ascii() { 1 } else { 4 })
    })
}

pub(in crate::orchestrator::context) fn active_frame_representation(
    frame: &ContextFrame,
    state: &MindState,
) -> String {
    let sources = frame.sources.join(" ");
    let provenance = format!(
        "{} {} {} {}",
        frame
            .provenance
            .formed_principal_id
            .as_deref()
            .unwrap_or("unknown"),
        frame
            .provenance
            .formed_session_id
            .as_deref()
            .unwrap_or("unknown"),
        frame.provenance.source_principal_ids.join(" "),
        frame.provenance.source_session_ids.join(" ")
    );
    let lifecycle = if state.retiring.contains_key(&frame.id) {
        "retiring"
    } else {
        "active"
    };
    format!(
        "(frame (id {}) (revision {}) (lifecycle (state {})) (sources {}) (provenance {}) (body {}))",
        frame.id, frame.revision, lifecycle, sources, provenance, frame.body
    )
}
