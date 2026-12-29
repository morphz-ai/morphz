use super::*;

#[path = "delta_mind.rs"]
mod delta_mind;
pub(super) use delta_mind::MindAdditions;

#[path = "delta_refresh.rs"]
mod delta_refresh;
#[cfg(test)]
pub(super) use delta_refresh::seed_turn_permissions;
pub(super) use delta_refresh::{local_work_history, schedule_permissions, LateInbox};

#[path = "delta_read.rs"]
mod delta_read;

#[path = "delta_receipts.rs"]
mod delta_receipts;

#[path = "delta_state.rs"]
mod delta_state;

#[path = "delta_execution.rs"]
mod delta_execution;
pub(super) use delta_execution::{append_execution_message, bind_settled_batch, SessionActivity};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) enum TerminalDecision {
    Deliver(String),
    NoReply(NoReplyMode),
    UserInput(crate::user_input::RequestUserInput),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) enum NoReplyMode {
    /// The Agent intentionally chooses not to send a Session message.
    Silent,
    /// The current Execution yields until a durable Runtime event wakes it or
    /// the finite fallback timer expires, whichever happens first.
    Wait {
        wait_secs: u64,
        explicitly_requested: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) struct ThreadYieldState {
    pub(in crate::orchestrator::orchestrator) active_background_tasks: usize,
    pub(in crate::orchestrator::orchestrator) pending_schedules: usize,
    pub(in crate::orchestrator::orchestrator) has_pending_thread_group: bool,
    pub(in crate::orchestrator::orchestrator) waiting_on_delegation: bool,
    pub(in crate::orchestrator::orchestrator) pending_routed_inputs: usize,
    pub(in crate::orchestrator::orchestrator) wait_secs: u64,
    pub(in crate::orchestrator::orchestrator) wait_explicitly_requested: bool,
}

/// Immutable provenance from the same model attempt as the terminal response.
/// Keep these related inputs together without altering their Event projection.
pub(in crate::orchestrator::orchestrator) struct TerminalResponseEvidence<'a> {
    pub(in crate::orchestrator::orchestrator) direct_reply: bool,
    pub(in crate::orchestrator::orchestrator) model_attempt_id: &'a str,
    pub(in crate::orchestrator::orchestrator) annotation_bundle: Option<&'a PersistedAnnotations>,
    pub(in crate::orchestrator::orchestrator) context_view_manifest: &'a ContextViewManifest,
    pub(in crate::orchestrator::orchestrator) provider_continuation:
        Option<&'a ProviderContinuation>,
    pub(in crate::orchestrator::orchestrator) prompt_cache_transport_seed:
        Option<&'a PromptCacheTransportSeed>,
    pub(in crate::orchestrator::orchestrator) prompt_cache_lineage_step:
        Option<&'a PromptCacheLineageStep>,
}

/// A dispatched attached child is no longer a queued Schedule, but its
/// unsettled Group remains an authoritative wake source for its exact owner.
/// Never infer this from arbitrary running work in the Session or from a
/// bounded Context projection. The generation filter is applied by the Store
/// before LIMIT so obsolete open Groups cannot hide a current dependency.
pub(in crate::orchestrator::orchestrator) async fn has_pending_owned_thread_group(
    store: &dyn SessionStore,
    activation: &ThreadActivationRecord,
) -> Result<bool, DynError> {
    let Some(current) = store.get_thread_by_root(&activation.root_turn_id).await? else {
        return Ok(false);
    };
    if current.lifecycle != ThreadLifecycle::Open
        || current.kind != ThreadKind::Execution
        || current.agent_id != activation.agent_id
        || current.context_id != activation.context_id
        || current.session_id != activation.session_id
        || current.initiating_principal_id != activation.initiating_principal_id
        || current.root_turn_id != activation.root_turn_id
        || current.generation != activation.generation
    {
        return Ok(false);
    }
    Ok(store
        .list_thread_groups(ThreadGroupFilter {
            context_id: Some(current.context_id.clone()),
            session_id: Some(current.session_id.clone()),
            supervisor_kind: Some(ThreadSupervisorKind::Thread),
            supervisor_id: Some(current.id.clone()),
            generation: Some(current.generation),
            status: Some(crate::memory::ThreadGroupStatus::Open),
            limit: Some(1),
            ..Default::default()
        })
        .await?
        .into_iter()
        .any(|group| {
            group.context_id == current.context_id
                && group.session_id == current.session_id
                && group.supervisor_kind == ThreadSupervisorKind::Thread
                && group.supervisor_id == current.id
                && group.generation == current.generation
                && group.status == crate::memory::ThreadGroupStatus::Open
        }))
}

/// A parent waiting only for attached children with future queued schedules
/// needs a finite recovery wake, but not a fresh model call every 60 seconds.
/// The schedule dispatcher will signal the child at its due time; group
/// settlement will signal the parent. Keep the short fallback if any pending
/// member has no future schedule, since it may already be doing work.
pub(in crate::orchestrator::orchestrator) async fn owned_group_next_schedule_wait_secs(
    store: &dyn SessionStore,
    activation: &ThreadActivationRecord,
) -> Result<Option<u64>, DynError> {
    let Some(current) = store.get_thread_by_root(&activation.root_turn_id).await? else {
        return Ok(None);
    };
    if current.lifecycle != ThreadLifecycle::Open
        || current.kind != ThreadKind::Execution
        || current.agent_id != activation.agent_id
        || current.context_id != activation.context_id
        || current.session_id != activation.session_id
        || current.initiating_principal_id != activation.initiating_principal_id
        || current.generation != activation.generation
    {
        return Ok(None);
    }
    let groups = store
        .list_thread_groups(ThreadGroupFilter {
            context_id: Some(current.context_id.clone()),
            session_id: Some(current.session_id.clone()),
            supervisor_kind: Some(ThreadSupervisorKind::Thread),
            supervisor_id: Some(current.id.clone()),
            generation: Some(current.generation),
            status: Some(crate::memory::ThreadGroupStatus::Open),
            ..Default::default()
        })
        .await?;
    if groups.is_empty() {
        return Ok(None);
    }
    let now = Utc::now();
    let mut earliest_due: Option<DateTime<Utc>> = None;
    for group in groups {
        if group.context_id != current.context_id
            || group.session_id != current.session_id
            || group.supervisor_kind != ThreadSupervisorKind::Thread
            || group.supervisor_id != current.id
            || group.generation != current.generation
            || group.status != crate::memory::ThreadGroupStatus::Open
        {
            return Ok(None);
        }
        let members = store.list_thread_group_members(&group.id).await?;
        let mut pending = false;
        for member in members {
            if member.status != crate::memory::ThreadGroupMemberStatus::Pending {
                continue;
            }
            pending = true;
            let due = store
                .list_schedules(Some(&member.thread_id), Some(ScheduleStatus::Queued))
                .await?
                .into_iter()
                .filter_map(|schedule| schedule.not_before)
                .filter(|due| *due > now)
                .min();
            let Some(due) = due else {
                return Ok(None);
            };
            earliest_due = Some(earliest_due.map_or(due, |earliest| earliest.min(due)));
        }
        if !pending {
            return Ok(None);
        }
    }
    let Some(due) = earliest_due else {
        return Ok(None);
    };
    let until_due = due.signed_duration_since(now).num_seconds().max(0) as u64;
    Ok(Some(until_due.saturating_add(60).min(24 * 60 * 60)))
}

pub(in crate::orchestrator::orchestrator) fn new_random_prefixed_id(
    prefix: &str,
) -> Result<String, DynError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|error| format!("Failed to generate {prefix} identity: {error}"))?;
    let random = bytes
        .into_iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!("{prefix}_{random}"))
}

pub(in crate::orchestrator::orchestrator) fn new_response_protocol_error_id(
) -> Result<String, DynError> {
    new_random_prefixed_id("response_protocol_error")
}

impl TerminalDecision {
    pub(in crate::orchestrator::orchestrator) fn disposition(&self) -> &'static str {
        match self {
            Self::Deliver(_) => "deliver",
            Self::NoReply(NoReplyMode::Silent) => "no_reply",
            Self::NoReply(NoReplyMode::Wait { .. }) => "wait",
            Self::UserInput(_) => crate::user_input::DISPOSITION,
        }
    }

    pub(in crate::orchestrator::orchestrator) fn wait_spec(&self) -> Option<(u64, bool)> {
        match self {
            Self::NoReply(NoReplyMode::Wait {
                wait_secs,
                explicitly_requested,
            }) => Some((*wait_secs, *explicitly_requested)),
            _ => None,
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn no_reply_tool_definition() -> crate::llm::ToolDefinition
{
    crate::llm::ToolDefinition {
        name: NO_REPLY_TOOL_NAME.to_string(),
        description: format!("Sole work/control call to end silently (mode=silent) or yield an execution Thread (mode=wait, fallback {DEFAULT_NO_REPLY_WAIT_SECS}s) only while it already owns a Runtime-verifiable background job, queued schedule, attached delegation, open group, or pending signal. Physical events wake early. Never use mode=wait in a dialogue_turn or to poll another independent Thread; use schedule_tx with after=[\"<thread_id>\"] instead. Does not complete Objectives or cancel work."),
        parameters: json!({
            "type": "object",
            "properties": {
                "mode": {
                    "type": "string",
                    "enum": ["silent", "wait"]
                },
                "wait_secs": {
                    "type": "integer",
                    "minimum": 1,
                    "description": format!("For mode=wait (default {DEFAULT_NO_REPLY_WAIT_SECS})")
                }
            },
            "required": ["mode"],
            "additionalProperties": false
        }),
    }
}

pub(in crate::orchestrator::orchestrator) fn morph_tool_definition() -> crate::llm::ToolDefinition {
    crate::llm::ToolDefinition {
        name: MORPH_TOOL_NAME.to_string(),
        description: "Switch posture from chat to work in place when external tools, code/file inspection, execution, delegation, or Objective/Schedule workflows are needed for the current evaluation. Returns no reply to the user; re-evaluates immediately in work posture.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "to": {
                    "type": "string",
                    "enum": ["work"],
                    "description": "Target posture to enter in place."
                },
                "reason": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Why work posture is needed for the current evaluation."
                }
            },
            "required": ["to", "reason"],
            "additionalProperties": false
        }),
    }
}

pub(in crate::orchestrator::orchestrator) fn classify_morph_call(
    response: &crate::llm::Response,
    native_arguments: bool,
) -> Result<Option<String>, String> {
    let morph_calls = response
        .tool_calls
        .iter()
        .filter(|call| call.func_name == MORPH_TOOL_NAME)
        .collect::<Vec<_>>();
    if morph_calls.is_empty() {
        return Ok(None);
    }
    if morph_calls.len() != 1 || response.tool_calls.len() != 1 {
        return Err("morph must be the only call in the response and appear once".to_string());
    }
    use crate::session_io::{native, Data};
    let mut object = native::parse_tool_arguments(&morph_calls[0].arguments)
        .map_err(|error| format!("Invalid morph arguments: {error}"))?;
    // Some models annotate the transition itself. This is a control,
    // not an execution. Do not publish annotations, acquire a tool, or
    // reprompt solely to remove display fields from a valid native call.
    if native_arguments
        && object.get(native::METADATA_KEY).is_some_and(|v| {
            v.object().is_ok_and(|meta| {
                meta.iter().all(|(key, value)| match key.as_str() {
                    "intent" => value.string().is_some(),
                    "execution" => {
                        value.string().is_some()
                            || value.object().is_ok_and(|fields| {
                                fields.iter().all(|(k, v)| {
                                    matches!(k.as_str(), "title" | "progress")
                                        && v.string().is_some()
                                })
                            })
                    }
                    _ => false,
                })
            })
        })
    {
        object.remove(native::METADATA_KEY);
    }
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "to" | "reason"))
    {
        return Err("morph accepts only to and reason".to_string());
    }
    if object.get("to").and_then(Data::string) != Some("work") {
        return Err("morph.to supports only \"work\"".to_string());
    }
    let reason = object
        .get("reason")
        .and_then(Data::string)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "morph.reason must be a non-empty string".to_string())?;
    Ok(Some(reason.to_string()))
}

pub(in crate::orchestrator::orchestrator) fn classify_terminal_response(
    response: &crate::llm::Response,
    native_arguments: bool,
) -> Result<Option<TerminalDecision>, String> {
    if let Some(request) = crate::user_input::classify(response, native_arguments)? {
        return Ok(Some(TerminalDecision::UserInput(request)));
    }
    let no_reply_calls = response
        .tool_calls
        .iter()
        .filter(|call| {
            call.func_name == NO_REPLY_TOOL_NAME
                && (!native_arguments
                    || crate::session_io::native::parse_tool_arguments(&call.arguments).is_ok())
        })
        .collect::<Vec<_>>();
    if no_reply_calls.is_empty() {
        if response.tool_calls.is_empty() {
            let content = response.content.trim();
            if content.is_empty() {
                return Err(
                    "Response contained neither non-empty text nor a no_reply call".to_string(),
                );
            }
            return Ok(Some(TerminalDecision::Deliver(response.content.clone())));
        }
        return Ok(None);
    }
    if no_reply_calls.len() != 1 || response.tool_calls.len() != 1 {
        return Err("no_reply must be the only call in the response and appear once".to_string());
    }
    let arguments: serde_json::Value = serde_json::from_str(&no_reply_calls[0].arguments)
        .map_err(|error| format!("Invalid no_reply argument JSON: {error}"))?;
    let object = arguments
        .as_object()
        .ok_or_else(|| "no_reply arguments must be a JSON object".to_string())?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "mode" | "wait_secs"))
    {
        return Err("no_reply accepts only mode and optional wait_secs".to_string());
    }
    let mode = match object.get("mode").and_then(|value| value.as_str()) {
        Some("silent") => {
            if object.contains_key("wait_secs") {
                return Err("no_reply.wait_secs is valid only with mode=\"wait\"".to_string());
            }
            NoReplyMode::Silent
        }
        Some("wait") => {
            let explicitly_requested = object.contains_key("wait_secs");
            let wait_secs = match object.get("wait_secs") {
                Some(value) => value.as_u64().ok_or_else(|| {
                    "no_reply.wait_secs must be a positive integer number of seconds".to_string()
                })?,
                None => DEFAULT_NO_REPLY_WAIT_SECS,
            };
            if wait_secs == 0 {
                return Err("no_reply.wait_secs must be at least 1 second".to_string());
            }
            NoReplyMode::Wait {
                wait_secs,
                explicitly_requested,
            }
        }
        _ => return Err("no_reply.mode supports only silent or wait".to_string()),
    };
    Ok(Some(TerminalDecision::NoReply(mode)))
}

pub(in crate::orchestrator::orchestrator) fn validate_objective_closure_review_response(
    initial_closure_review: bool,
    decision: Option<TerminalDecision>,
) -> Result<Option<TerminalDecision>, String> {
    if initial_closure_review && decision.is_some() {
        Err(OBJECTIVE_CLOSURE_REVIEW_PROTOCOL_ERROR.to_string())
    } else {
        Ok(decision)
    }
}

pub(in crate::orchestrator::orchestrator) fn validate_final_reply_response(
    effective_phase: &str,
    objective_control_available: bool,
    response: &crate::llm::Response,
    decision: Option<TerminalDecision>,
) -> Result<Option<TerminalDecision>, String> {
    if effective_phase == "schedule-receipt" {
        return match decision {
            Some(TerminalDecision::Deliver(_))
            | Some(TerminalDecision::NoReply(NoReplyMode::Silent)) => Ok(decision),
            _ => Err("The scheduling wait is committed. Explain the arrangement using the active response format and enabled annotation contract, or exclusively call no_reply(mode=silent). No further work tools or new waits are permitted in this receipt-only response.".into()),
        };
    }
    if effective_phase == "objective-finalization" {
        return match decision {
            Some(TerminalDecision::Deliver(_))
            | Some(TerminalDecision::NoReply(NoReplyMode::Silent)) => Ok(decision),
            Some(TerminalDecision::NoReply(NoReplyMode::Wait { .. })) => Err(
                "Objective finalization cannot enter a waiting state; submit the complete final report, or call no_reply(mode=silent) only when no message is needed"
                    .to_string(),
            ),
            Some(TerminalDecision::UserInput(_)) => Err("Objective finalization cannot ask a new user question".into()),
            None => Err(
                "Objective finalization must return final content using the active response format and enabled annotation contract, without work tools, or exclusively call no_reply(mode=silent)"
                    .to_string(),
            ),
        };
    }
    if effective_phase != "final-reply" || decision.is_some() {
        return Ok(decision);
    }
    let is_objective_control = objective_control_available
        && response.tool_calls.len() == 1
        && response.tool_calls[0].func_name == "objective_update";
    if is_objective_control {
        Ok(None)
    } else {
        Err(
            "The final-reply phase must return final content using the active response format and enabled annotation contract, exclusively call no_reply, or exclusively call objective_update for the currently bound active Objective"
                .to_string(),
        )
    }
}

pub(in crate::orchestrator::orchestrator) fn completed_objective_update_call(
    response: &crate::llm::Response,
    native_arguments: bool,
) -> bool {
    if response.tool_calls.len() != 1 || !response.content.trim().is_empty() {
        return false;
    }
    let call = &response.tool_calls[0];
    if call.func_name != "objective_update"
        || (native_arguments
            && crate::session_io::native::parse_tool_arguments(&call.arguments).is_err())
    {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(&call.arguments)
        .ok()
        .and_then(|arguments| {
            arguments
                .get("status")
                .and_then(serde_json::Value::as_str)
                .map(|status| status == "completed")
        })
        .unwrap_or(false)
}

pub(in crate::orchestrator::orchestrator) fn validate_objective_completion_call(
    response: &crate::llm::Response,
    native_arguments: bool,
) -> Result<(), String> {
    let completion_calls = response
        .tool_calls
        .iter()
        .filter(|call| {
            call.func_name == "objective_update"
                && (!native_arguments
                    || crate::session_io::native::parse_tool_arguments(&call.arguments).is_ok())
                && serde_json::from_str::<serde_json::Value>(&call.arguments)
                    .ok()
                    .and_then(|arguments| {
                        arguments
                            .get("status")
                            .and_then(serde_json::Value::as_str)
                            .map(|status| status == "completed")
                    })
                    .unwrap_or(false)
        })
        .count();
    if completion_calls == 0 {
        return Ok(());
    }
    if completed_objective_update_call(response, native_arguments) {
        Ok(())
    } else {
        Err("objective_update(status=completed) must be the only tool call in the response and cannot be accompanied by ordinary text; Runtime will provide a dedicated final-delivery Attempt in the same Activation".to_string())
    }
}

pub(in crate::orchestrator::orchestrator) fn validate_schedule_tx_response(
    response: &crate::llm::Response,
    native_arguments: bool,
) -> Result<(), String> {
    let schedule_calls = response
        .tool_calls
        .iter()
        .filter(|call| {
            call.func_name == "schedule_tx"
                && (!native_arguments
                    || crate::session_io::native::parse_tool_arguments(&call.arguments).is_ok())
        })
        .count();
    if schedule_calls == 0 {
        return Ok(());
    }
    if schedule_calls != 1 || response.tool_calls.len() != 1 {
        return Err(
            "schedule_tx must be the only tool in the response and appear once; it cannot be mixed with physical tools, context_tx, or another schedule_tx"
                .to_string(),
        );
    }
    Ok(())
}

pub(in crate::orchestrator::orchestrator) const PROMPT_CACHE_TRANSPORT_SEED_VERSION: u8 = 6;
pub(in crate::orchestrator::orchestrator) const STRUCTURED_CONTEXT_DELTA_VERSION: u8 = 4;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub(in crate::orchestrator::orchestrator) enum PromptCacheDeltaKind {
    #[default]
    ToolOutput,
    Observation,
    MindAppend,
    TurnEntry,
}

impl PromptCacheDeltaKind {
    pub(in crate::orchestrator::orchestrator) fn is_tool_output(&self) -> bool {
        matches!(self, Self::ToolOutput)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) struct PromptCacheStructuredDelta {
    pub(in crate::orchestrator::orchestrator) source_sequence: u64,
    pub(in crate::orchestrator::orchestrator) observation_id: String,
    /// Optional receipt provenance. Off retains the original serialized bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) source_observation_id: Option<String>,
    #[serde(default, skip_serializing_if = "PromptCacheDeltaKind::is_tool_output")]
    pub(in crate::orchestrator::orchestrator) kind: PromptCacheDeltaKind,
    /// Assistant call event ID already represented by this delta's `(source ...)`
    /// form so cross-turn observation deltas do not duplicate it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) covered_assistant_call_id: Option<String>,
    pub(in crate::orchestrator::orchestrator) text: String,
}

impl PromptCacheStructuredDelta {
    /// The tool result may still be visible after its assistant event
    /// retires. Even with annotations off, its source can include assistant
    /// text, native arguments and a continuation from that event.
    pub(super) fn covers_retired_call(&self, retired: &BTreeSet<String>) -> bool {
        self.covered_assistant_call_id
            .as_ref()
            .is_some_and(|id| retired.contains(id))
    }

    pub(super) fn is_valid_cached_form(&self) -> bool {
        self.valid_in_visibility(None)
    }

    pub(super) fn valid_in_visibility(
        &self,
        scope: Option<&delta_refresh::SessionVisibility>,
    ) -> bool {
        let Ok(form) = crate::sexpr::parse(&self.text) else {
            return false;
        };
        if !self.text.starts_with("(context-delta ") || form_name(&form) != Some("context-delta") {
            return false;
        }
        match self.kind {
            PromptCacheDeltaKind::TurnEntry => {
                form.get_path(&["operation"]) == Some(&delta_atom("set-active-evaluation"))
                    && scope.is_none_or(|visible| visible.covers(&form))
                    && ["kernel", "evaluation-environment", "evaluate"]
                        .iter()
                        .all(|key| named_form(&form, key).is_some())
            }
            PromptCacheDeltaKind::MindAppend => {
                form.get_path(&["operation"]) == Some(&delta_atom("append-mind"))
            }
            PromptCacheDeltaKind::Observation | PromptCacheDeltaKind::ToolOutput => {
                form.get_path(&["operation"]) == Some(&delta_atom("append-inbox-observation"))
                    && named_form(&form, "inbox-append").is_some()
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub(in crate::orchestrator::orchestrator) struct PromptCacheSessionSeedMetadata {
    pub(in crate::orchestrator::orchestrator) session_contract_digest: Option<String>,
    pub(in crate::orchestrator::orchestrator) root_turn_id: Option<String>,
    pub(in crate::orchestrator::orchestrator) context_version: Option<u64>,
    pub(in crate::orchestrator::orchestrator) session_directory_fingerprint: Option<String>,
    pub(in crate::orchestrator::orchestrator) observation_state_fingerprint: Option<String>,
    pub(in crate::orchestrator::orchestrator) pressure_level: Option<String>,
    pub(in crate::orchestrator::orchestrator) seed_max_observation_sequence: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(in crate::orchestrator::orchestrator) struct PromptCacheTransportSeed {
    pub(in crate::orchestrator::orchestrator) version: u8,
    pub(in crate::orchestrator::orchestrator) contract_digest: String,
    /// One complete canonical Context. It is always the first content block
    /// and remains independently evaluable even when every delta is rebuilt.
    pub(in crate::orchestrator::orchestrator) context_message: Message,
    /// Exact active Observation identities represented inside context_message.
    /// Retiring one of these requires a new seed; retiring a delta Observation
    /// only rebuilds the delta projection after this immutable base.
    pub(in crate::orchestrator::orchestrator) context_observation_ids: BTreeSet<String>,
    /// Deltas already visible in the request which produced the assistant_call
    /// carrying this seed. They predate that Event and therefore cannot be
    /// reconstructed solely by scanning later Event rows.
    pub(in crate::orchestrator::orchestrator) initial_deltas: Vec<PromptCacheStructuredDelta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) session_contract_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) root_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) context_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) session_directory_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) observation_state_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) pressure_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::orchestrator::orchestrator) seed_max_observation_sequence: Option<u64>,
}

impl PromptCacheTransportSeed {
    pub(in crate::orchestrator::orchestrator) fn with_session_metadata(
        mut self,
        meta: PromptCacheSessionSeedMetadata,
    ) -> Self {
        self.session_contract_digest = meta.session_contract_digest;
        self.root_turn_id = meta.root_turn_id;
        self.context_version = meta.context_version;
        self.session_directory_fingerprint = meta.session_directory_fingerprint;
        self.observation_state_fingerprint = meta.observation_state_fingerprint;
        self.pressure_level = meta.pressure_level;
        self.seed_max_observation_sequence = meta.seed_max_observation_sequence;
        self
    }
}

/// Incremental step on an assistant call or the Runtime's explicit wait
/// boundary. A wait can restore its own branch but cannot establish a seed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) struct PromptCacheLineageStep {
    pub(in crate::orchestrator::orchestrator) version: u8,
    pub(in crate::orchestrator::orchestrator) seed_event_id: String,
    pub(in crate::orchestrator::orchestrator) seed_event_sequence: u64,
    pub(in crate::orchestrator::orchestrator) root_turn_id: String,
    pub(in crate::orchestrator::orchestrator) activation_id: String,
    pub(in crate::orchestrator::orchestrator) appended_deltas: Vec<PromptCacheStructuredDelta>,
}

/// Request-local only. Neither the bytes nor the right to project a step
/// may be recovered from the prompt-cache lineage.
#[derive(Debug)]
pub(super) struct DeltaMedia {
    pub(super) index: usize,
    pub(super) count: usize,
    pub(super) owned_images: bool,
}

#[derive(Debug, Default)]
pub(in crate::orchestrator::orchestrator) struct ToolContinuationEnvelope {
    pub(in crate::orchestrator::orchestrator) messages: Vec<Message>,
    pub(super) media: HashMap<String, DeltaMedia>,
    pub(in crate::orchestrator::orchestrator) delivered_output_ids: HashSet<String>,
    pub(in crate::orchestrator::orchestrator) delivered_output_sequence_upper_bound: u64,
    pub(in crate::orchestrator::orchestrator) structured_deltas: Vec<PromptCacheStructuredDelta>,
    pub(in crate::orchestrator::orchestrator) prompt_cache_transport_seed:
        Option<PromptCacheTransportSeed>,
    pub(in crate::orchestrator::orchestrator) prompt_cache_seed_event_id: Option<String>,
    pub(in crate::orchestrator::orchestrator) prompt_cache_seed_event_sequence: Option<u64>,
    pub(in crate::orchestrator::orchestrator) prompt_cache_persisted_delta_count: usize,
}

impl ToolContinuationEnvelope {
    /// Keep images/files in the current request in the order of their
    /// corresponding outputs. Only the text projection enters the lineage.
    pub(super) fn delta_request(
        &self,
        system: &Message,
        context: Message,
        deltas: &[PromptCacheStructuredDelta],
        retained_images: &[(String, Message)],
    ) -> Vec<Message> {
        let mut request = vec![system.clone(), context];
        request.extend(retained_images.iter().map(|(_, m)| m.clone()));
        if !self.media.is_empty() {
            request.extend(deltas.iter().filter_map(|delta| {
                let media = self.media.get(&delta.observation_id)?;
                Some(self.messages[media.index].clone())
            }));
        }
        request
    }

    /// Verify the entire batch. Admission measures the actual model encoding.
    pub(super) fn fits_delta_seed(&self) -> bool {
        if self.structured_deltas.len() != self.delivered_output_ids.len() {
            return false;
        }
        if self
            .messages
            .iter()
            .filter(|m| m.name.as_deref() == Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME))
            .count()
            != self.media.len()
            || self.media.iter().any(|(id, media)| {
                !self.delivered_output_ids.contains(id)
                    || media.count == 0
                    || self
                        .messages
                        .get(media.index)
                        .and_then(|m| m.name.as_deref())
                        != Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME)
            })
        {
            return false;
        }
        let mut seen = HashSet::new();
        self.structured_deltas.iter().all(|delta| {
            self.delivered_output_ids.contains(&delta.observation_id)
                && seen.insert(&delta.observation_id)
        })
    }
}

/// Storage guard, not a token counter. Use at least the already serialized
/// Context and the local estimate's four bytes per token. Allow space for
/// both sides of a tool exchange and the nested JSON escaping in an Event.
/// Actual admission still uses the measured request and model pressure.
pub(super) fn cache_projection_budget(hard_limit: usize, context: &Message) -> usize {
    hard_limit
        .saturating_mul(4)
        .max(context.content.len())
        .saturating_mul(2 * 2 * 2)
}

pub(in crate::orchestrator::orchestrator) struct SessionDeltaCacheRequest<'a> {
    pub(super) context_id: &'a str,
    pub(super) principal_id: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) max_bytes: usize,
    pub(in crate::orchestrator::orchestrator) session_id: &'a str,
    pub(in crate::orchestrator::orchestrator) root_turn_id: &'a str,
    pub(in crate::orchestrator::orchestrator) activation_id: &'a str,
    pub(in crate::orchestrator::orchestrator) event_sequence_upper_bound: u64,
    pub(in crate::orchestrator::orchestrator) event_visibility_snapshot: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) legacy_contract_digest: &'a str,
    pub(in crate::orchestrator::orchestrator) session_contract_digest: &'a str,
    pub(in crate::orchestrator::orchestrator) posture: SessionPosture,
    pub(in crate::orchestrator::orchestrator) allow_cross_turn: bool,
    pub(super) allow_bound_turn: bool,
    pub(super) split_state: bool,
    pub(in crate::orchestrator::orchestrator) context_version: u64,
    pub(in crate::orchestrator::orchestrator) session_directory_fingerprint: &'a str,
    pub(in crate::orchestrator::orchestrator) observation_state_fingerprint: &'a str,
    pub(in crate::orchestrator::orchestrator) pressure_level: &'a str,
    pub(in crate::orchestrator::orchestrator) retired_observation_ids: &'a BTreeSet<String>,
    pub(super) mind_source_labels: Option<&'a HashMap<String, String>>,
    pub(in crate::orchestrator::orchestrator) context_observations: &'a [ContextObservation],
    pub(super) media: &'a HashMap<String, DeltaMedia>,
    pub(in crate::orchestrator::orchestrator) protocol: ResponseAnnotationProtocol,
    pub(in crate::orchestrator::orchestrator) current_context_message: &'a Message,
    pub(in crate::orchestrator::orchestrator) context_message_prefix: &'a str,
}

impl SessionDeltaCacheRequest<'_> {
    pub(in crate::orchestrator::orchestrator) fn cache_read<'a>(
        &'a self,
        window: crate::memory::prompt_cache_page::PromptCacheWindow<'a>,
    ) -> crate::memory::prompt_cache_page::PromptCacheRead<'a> {
        crate::memory::prompt_cache_page::PromptCacheRead {
            max_bytes: self.max_bytes,
            session_id: self.session_id,
            through: self.event_sequence_upper_bound,
            visibility_snapshot: self.event_visibility_snapshot,
            window,
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn retain_pending_continuation_calls(
    attempt_id: &str,
    calls: Vec<crate::llm::ToolCall>,
    outputs: &HashMap<(String, String), Event>,
    retired_observation_ids: &BTreeSet<String>,
    native: Option<&ProviderContinuation>,
) -> Vec<crate::llm::ToolCall> {
    // A signed Gemini response is one ordered batch. If a sibling needs a
    // response, its committed context_tx must travel with it. Never restore
    // a retired/missing result or retain a maintenance-only batch.
    let signed_batch = matches!(native, Some(ProviderContinuation::GeminiContent { parts, .. }) if !parts.is_empty())
        && calls.len() > 1
        && calls.iter().any(|call| call.function.name != "context_tx")
        && calls.iter().all(|call| {
            outputs
                .get(&(attempt_id.to_string(), call.id.clone()))
                .is_some_and(|output| !retired_observation_ids.contains(&output.id))
        });
    if signed_batch {
        return calls;
    }
    calls
        .into_iter()
        .filter(|call| {
            outputs
                .get(&(attempt_id.to_string(), call.id.clone()))
                .is_some_and(|output| {
                    // A successful context transaction is already reflected by
                    // the freshly compiled Mind projection. Replaying its large
                    // request/receipt pair through the Provider protocol creates
                    // a second, non-retirable context and can make maintenance
                    // increase pressure instead of relieving it. Failures remain
                    // in the current envelope so the model can correct the transaction.
                    !context_tx_output_succeeded(output)
                        && !retired_observation_ids.contains(&output.id)
                })
        })
        .collect()
}

pub(in crate::orchestrator::orchestrator) fn prompt_cache_transport_contract_digest(
    model_alias: &str,
    reasoning_effort: &str,
    phase: &str,
    system_message: &Message,
    tools: &[ToolDefinition],
) -> String {
    let encoded = serde_json::to_vec(&json!({
        "version": PROMPT_CACHE_TRANSPORT_SEED_VERSION,
        "model_alias": model_alias,
        "reasoning_effort": reasoning_effort,
        "phase": phase,
        "system_role": system_message.role,
        "system_content": model_visible_message_text(system_message),
        "tools": tools,
    }))
    .unwrap_or_default();
    format!("sha256:{:x}", Sha256::digest(encoded))
}

pub(in crate::orchestrator::orchestrator) fn prompt_cache_transport_contract_digest_with_custom(
    model_alias: &str,
    reasoning_effort: &str,
    phase: &str,
    system_message: &Message,
    tools: &[ToolDefinition],
    rom: Option<&crate::context::ThreadCustomManifest>,
) -> String {
    let legacy = prompt_cache_transport_contract_digest(
        model_alias,
        reasoning_effort,
        phase,
        system_message,
        tools,
    );
    let Some(rom) = rom.filter(|rom| !rom.entries.is_empty()) else {
        return legacy;
    };
    // The structured transport can substitute an older Context message. A
    // stable System/tools contract alone must never authorize a stale Custom seed.
    // Existing Threads retain their exact legacy transport contract. Renaming
    // current concepts must not invalidate an already-persisted cache seed.
    let refs = rom
        .entries
        .iter()
        .map(|e| (&e.entry_id, e.revision, &e.content_hash))
        .collect::<Vec<_>>();
    let payload = if rom.compiler_hash == crate::context::legacy_compiler_hash() {
        json!({
            "base": legacy,
            "rom_manifest": rom.manifest_hash,
            "rom_compiler": rom.compiler_hash,
            "rom_versions": refs,
        })
    } else {
        json!({
            "base": legacy,
            "custom_manifest": rom.manifest_hash,
            "custom_compiler": rom.compiler_hash,
            "custom_versions": refs,
        })
    };
    let encoded = serde_json::to_vec(&payload).expect("Custom cache contract serializes");
    format!("sha256:{:x}", Sha256::digest(encoded))
}

pub(in crate::orchestrator::orchestrator) fn receipt_cache_owner_binding(
    thread: &ThreadRecord,
) -> serde_json::Value {
    json!({
        "agent_id":thread.agent_id,"context_id":thread.context_id,
        "session_id":thread.session_id,"root_turn_id":thread.root_turn_id,
        "initiating_principal_id":thread.initiating_principal_id,
    })
}

pub(in crate::orchestrator::orchestrator) fn receipt_cache_contract_digest(
    legacy: String,
    protocol: ResponseAnnotationProtocol,
    scope: &response_annotations::ExecutionScope,
    owner: &serde_json::Value,
) -> String {
    if protocol.is_off() {
        return legacy;
    }
    let encoded = serde_json::to_vec(&json!({
        "base": legacy,
        "response_annotation_receipt_encoding": response_annotations::RECEIPT_ENCODING_VERSION,
        "protocol": protocol,
        "scope": scope,
        "owner": owner,
    }))
    .expect("Receipt cache contract serializes");
    format!("sha256:{:x}", Sha256::digest(encoded))
}

pub(in crate::orchestrator::orchestrator) struct SessionDeltaContractInputs<'a> {
    pub(in crate::orchestrator::orchestrator) legacy_contract_digest: &'a str,
    pub(in crate::orchestrator::orchestrator) agent_id: &'a str,
    pub(in crate::orchestrator::orchestrator) context_id: &'a str,
    pub(in crate::orchestrator::orchestrator) session_id: &'a str,
    pub(in crate::orchestrator::orchestrator) initiating_principal_id: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) posture: SessionPosture,
    pub(in crate::orchestrator::orchestrator) omit_language_card: bool,
    pub(in crate::orchestrator::orchestrator) response_annotations: ResponseAnnotationProtocol,
    pub(in crate::orchestrator::orchestrator) harness_profile: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) harness_binding: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) runtime_directive: Option<(&'a str, &'a str)>,
    pub(in crate::orchestrator::orchestrator) return_binding:
        &'a crate::session_io::response::ReturnBinding,
    pub(in crate::orchestrator::orchestrator) capability_bindings:
        &'a [crate::memory::ContextCapabilityBindingRecord],
    pub(in crate::orchestrator::orchestrator) execution_targets:
        &'a [crate::memory::ExecutionTargetRecord],
    pub(in crate::orchestrator::orchestrator) execution_target_access:
        &'a [crate::orchestrator::context::ExecutionTargetAccessView],
    pub(in crate::orchestrator::orchestrator) evaluation_model_policy:
        &'a crate::orchestrator::context::EvaluationModelPolicy,
}

impl<'a> SessionDeltaContractInputs<'a> {
    pub(super) fn for_view(
        legacy_contract_digest: &'a str,
        thread: &'a ThreadRecord,
        context: &'a ContextView,
        overlay: EvaluationContextOverlay<'a>,
        response_annotations: ResponseAnnotationProtocol,
    ) -> Result<Self, DynError> {
        Ok(Self {
            legacy_contract_digest,
            agent_id: &thread.agent_id,
            context_id: &context.context_id,
            session_id: &context.active_session_id,
            initiating_principal_id: thread.initiating_principal_id.as_deref(),
            posture: overlay.posture,
            omit_language_card: overlay.omit_language_card,
            response_annotations,
            harness_profile: overlay.evaluation_profile,
            harness_binding: overlay.harness_binding,
            runtime_directive: overlay.runtime_directive,
            return_binding: overlay
                .return_binding
                .ok_or("Missing activation return binding")?,
            capability_bindings: &context.capability_bindings,
            execution_targets: &context.execution_targets,
            execution_target_access: &context.execution_target_access,
            evaluation_model_policy: &context.evaluation_model_policy,
        })
    }
}

/// Provider routing only. Seed admission, local history, target access and
/// generation checks must always use the full session digest below. A fresh
/// session need not evict the identical tools and system instructions of
/// this agent and principal. No prompt content or local ID is sent as a key.
pub(super) fn delta_provider_scope(
    inputs: &SessionDeltaContractInputs<'_>,
    session_digest: &str,
) -> String {
    let Some(principal) = inputs.initiating_principal_id.filter(|id| !id.is_empty()) else {
        return session_digest.to_owned();
    };
    if inputs.agent_id.is_empty() || inputs.posture != SessionPosture::Work {
        return session_digest.to_owned();
    }
    // legacy_contract_digest binds model, effort, phase, system, tools and
    // Custom. The encoder also binds the stable protocol prefix, and the
    // provider hashes the final model, instructions and native definitions.
    let scope = (
        "morphz.responses.routing.v1",
        inputs.legacy_contract_digest,
        inputs.agent_id,
        principal,
        inputs.posture.as_str(),
        inputs.omit_language_card,
        inputs.response_annotations,
        inputs.harness_profile,
        inputs.harness_binding,
        inputs.runtime_directive,
        &inputs.return_binding.format.id,
        &inputs.return_binding.format.version,
        &inputs.return_binding.format.encoding,
        inputs.return_binding.annotations_enabled,
    );
    let bytes = serde_json::to_vec(&scope).expect("Delta provider routing scope serializes");
    format!("sha256:{:x}", Sha256::digest(bytes))
}

/// Fences every security, posture, harness, principal, and capability invariant
/// required to reuse a canonical Context seed across user turns in one Session.
pub(in crate::orchestrator::orchestrator) fn session_delta_contract_digest(
    inputs: &SessionDeltaContractInputs<'_>,
) -> String {
    let mut contract = json!({
        "version": PROMPT_CACHE_TRANSPORT_SEED_VERSION,
        // Pre-scope seeds could contain another session's private task IDs
        // even when that session was absent from the rendered directory.
        "session_work_visibility": 1,
        "legacy": inputs.legacy_contract_digest,
        "agent_id": inputs.agent_id,
        "context_id": inputs.context_id,
        "session_id": inputs.session_id,
        "initiating_principal_id": inputs.initiating_principal_id,
        "posture": inputs.posture.as_str(),
        "omit_language_card": inputs.omit_language_card,
        "response_annotations": inputs.response_annotations,
        "response_annotation_receipt_encoding": response_annotations::RECEIPT_ENCODING_VERSION,
        "harness_profile": inputs.harness_profile,
        "harness_binding": inputs.harness_binding,
        "runtime_directive": inputs.runtime_directive,
        "return_format": {
            "id": &inputs.return_binding.format.id,
            "version": &inputs.return_binding.format.version,
            "encoding": inputs.return_binding.format.encoding,
            "annotations_enabled": inputs.return_binding.annotations_enabled,
        },
        "capability_bindings": inputs.capability_bindings,
        "execution_targets": inputs.execution_targets,
        "execution_target_access": inputs.execution_target_access,
        "evaluation_model_policy": inputs.evaluation_model_policy,
    });
    // Context projection has already applied freshness, visibility and target
    // grants. A new heartbeat alone changes neither the projected target nor
    // its revision. Retain heartbeat presence and every other descriptor field,
    // including new fields, without changing the source records or their TTL.
    if let Some(targets) = contract["execution_targets"].as_array_mut() {
        for target in targets {
            if target["last_seen_at"].is_string() {
                target["last_seen_at"] = serde_json::Value::Bool(true);
            }
        }
    }
    let encoded = serde_json::to_vec(&contract).expect("Session delta cache contract serializes");
    format!("sha256:{:x}", Sha256::digest(encoded))
}

/// Use the final, authorized Inbox for both the seed and the lineage proof.
/// Only current native receipts were intentionally excluded from that Inbox.
/// Never union both views: a demoted peer or retired source must stay absent.
pub(super) fn align_continuation_sources(
    delta: &mut Vec<ContextObservation>,
    canonical: &[ContextObservation],
    session: &str,
    retired: &BTreeSet<String>,
    delivered: &HashSet<String>,
) {
    delta.retain(|row| {
        delivered.contains(&row.id)
            && row.kind == crate::event::TYPE_TOOL_OUTPUT
            && row.session_id.as_deref() == Some(session)
            && !retired.contains(&row.id)
    });
    delta.extend_from_slice(canonical);
    delta.sort_by_key(|row| row.sequence);
}

/// The ordinary continuation omits the latest tool outputs, so it can have
/// a different user-text budget than the preliminary Delta view. Match the
/// canonical projection and fence both seeds and previously appended deltas
/// whenever the set of reference-only user Events changes.
pub(super) fn bind_user_text_projection(
    digest: String,
    canonical: &[ContextObservation],
    delta: &mut [ContextObservation],
) -> String {
    if !canonical
        .iter()
        .chain(delta.iter())
        .any(|o| o.truncated && o.budgeted_user_text())
    {
        return digest;
    }
    let user_rows = canonical
        .iter()
        .filter(|o| o.budgeted_user_text())
        .map(|o| (o.id.as_str(), o))
        .collect::<std::collections::BTreeMap<_, _>>();
    for row in delta.iter_mut().filter(|o| o.budgeted_user_text()) {
        if let Some(current) = user_rows.get(row.id.as_str()) {
            if row.truncated != current.truncated {
                row.clone_from(current);
            }
        }
    }
    let omitted = user_rows
        .values()
        .filter(|o| o.truncated)
        .map(|o| &o.id)
        .collect::<Vec<_>>();
    if omitted.is_empty() {
        return digest;
    }
    let encoded = serde_json::to_vec(&(digest, omitted)).expect("User projection serializes");
    format!("sha256:{:x}", Sha256::digest(encoded))
}

pub(in crate::orchestrator::orchestrator) fn receipt_cache_seed_sources_visible(
    seed: &PromptCacheTransportSeed,
    observations: &[ContextObservation],
) -> bool {
    let visible = observations
        .iter()
        .map(|observation| observation.id.as_str())
        .collect::<HashSet<_>>();
    seed.context_observation_ids
        .iter()
        .all(|id| visible.contains(id.as_str()))
        && seed.initial_deltas.iter().all(|delta| {
            delta
                .source_observation_id
                .as_deref()
                .is_none_or(|id| visible.contains(id))
        })
}

pub(in crate::orchestrator::orchestrator) fn comparable_delta_measurement(
    baseline: Option<&PromptTokenCount>,
    mut candidate: PromptTokenCount,
) -> Option<PromptTokenCount> {
    let baseline = baseline?;
    if baseline.model != candidate.model
        || local_counter_source(&baseline.source) != local_counter_source(&candidate.source)
        || baseline.calibration_shape != candidate.calibration_shape
    {
        return None;
    }
    match (&baseline.accuracy, &candidate.accuracy) {
        (PromptTokenAccuracy::Exact, PromptTokenAccuracy::Exact) => {}
        (PromptTokenAccuracy::Exact, _) | (_, PromptTokenAccuracy::Exact) => return None,
        _ => {
            if baseline.base_estimate_tokens == 0 || candidate.base_estimate_tokens == 0 {
                return None;
            }
            // Compare with the already measured Full request's calibration,
            // not a different scope's provider/default-model estimate. Keep
            // the candidate's own actual-request calibration identity.
            candidate.tokens = apply_prompt_estimate_delta(
                baseline.tokens,
                candidate.base_estimate_tokens,
                baseline.base_estimate_tokens,
            );
            candidate.source = baseline.source.clone();
            candidate.accuracy = baseline.accuracy.clone();
        }
    }
    Some(candidate)
}

/// A Full forecast of "headroom" is provisional. An existing owner, sibling
/// or ineligible request must never acquire another lease when we remeasure.
pub(super) fn delta_warning_measurement(
    baseline: Option<&PromptTokenCount>,
    candidate: Option<&PromptTokenCount>,
    pressure: &ContextPressure,
    assignment: Option<crate::context_economics::MaintenanceAssignment>,
) -> Option<PromptTokenCount> {
    use crate::context_economics::MaintenanceAssignment::Headroom;
    let measured = comparable_delta_measurement(baseline, candidate?.clone())?;
    let critical = pressure
        .hard_limit
        .saturating_sub(pressure.maintenance_reserve);
    if baseline?.tokens >= critical || !(pressure.soft_limit..critical).contains(&measured.tokens) {
        return None;
    }
    match (assignment, pressure.level.as_str()) {
        (None, "normal" | "notice") => Some(measured),
        (Some(Headroom), "warning") if measured.tokens > pressure.estimated_tokens => {
            Some(measured)
        }
        _ => None,
    }
}

/// Rerendering the warning or binding a receipt changes the request size.
/// Keep the Full request's usage calibration across a comparable recount.
pub(super) fn remeasure_full(
    original: Option<&PromptTokenCount>,
    latest: Option<PromptTokenCount>,
) -> Option<PromptTokenCount> {
    let current = latest?;
    if original.is_some_and(|m| m.accuracy == PromptTokenAccuracy::UsageCalibratedEstimate) {
        if let Some(adjusted) = comparable_delta_measurement(original, current.clone()) {
            return Some(adjusted);
        }
    }
    Some(current)
}

pub(in crate::orchestrator::orchestrator) fn receipt_delta_candidate_measurement(
    baseline: Option<&PromptTokenCount>,
    candidate: PromptTokenCount,
    pressure: &ContextPressure,
) -> Option<PromptTokenCount> {
    let candidate = comparable_delta_measurement(baseline, candidate)?;
    let full = baseline?.tokens;
    let critical = pressure
        .hard_limit
        .saturating_sub(pressure.maintenance_reserve);
    // Never cross a critical boundary or silently enter the warning band.
    // A coordinated warning can have a smaller canonical fallback.
    if full >= critical
        || candidate.tokens >= critical
        || (full < pressure.soft_limit
            && candidate.tokens >= pressure.soft_limit
            && pressure.level != "warning")
    {
        return None;
    }
    Some(candidate)
}

pub(in crate::orchestrator::orchestrator) fn prompt_cache_transport_seed(
    contract_digest: String,
    context_message: &Message,
    context_observation_ids: BTreeSet<String>,
    initial_deltas: Vec<PromptCacheStructuredDelta>,
) -> PromptCacheTransportSeed {
    PromptCacheTransportSeed {
        version: PROMPT_CACHE_TRANSPORT_SEED_VERSION,
        contract_digest,
        context_message: context_message.clone(),
        context_observation_ids,
        initial_deltas,
        session_contract_digest: None,
        root_turn_id: None,
        context_version: None,
        session_directory_fingerprint: None,
        observation_state_fingerprint: None,
        pressure_level: None,
        seed_max_observation_sequence: None,
    }
}

fn parse_context_sexpr_body(message: &Message, prefix: &str) -> Result<SExpr, DynError> {
    let visible = model_visible_message_text(message);
    let encoded = visible
        .strip_prefix(&format!("{prefix}\n"))
        .ok_or("Structured ContextDelta requires the Runtime Context prefix")?;
    Ok(crate::sexpr::parse(encoded)?)
}

pub(in crate::orchestrator::orchestrator) fn context_section_fingerprint(
    context_message: &Message,
    prefix: &str,
    section_name: &str,
) -> Result<String, DynError> {
    let tree = parse_context_sexpr_body(context_message, prefix)?;
    let section = tree
        .get_path(&[section_name])
        .map(ToString::to_string)
        .unwrap_or_else(|| "absent".to_string());
    Ok(format!("sha256:{:x}", Sha256::digest(section.as_bytes())))
}

/// Fingerprints the `session-directory` structure while ignoring the active
/// session's own per-turn `last_activity_at` and `active_activation_ids`.
pub(in crate::orchestrator::orchestrator) fn session_directory_structural_fingerprint(
    sessions: &[crate::orchestrator::context::ProjectedSession],
    active_session_id: &str,
) -> String {
    let items = sessions
        .iter()
        .map(|entry| {
            let s = &entry.session;
            let is_active = s.id == active_session_id;
            json!({
                "id": &s.id,
                "status": s.status.as_str(),
                "attention": s.attention_state.as_str(),
                "attention_revision": s.attention_revision,
                "projection": &entry.projection,
                "title": &s.title,
                "principal_ids": &entry.principal_ids,
                "model_alias": &s.model_alias,
                "parent_session_id": &s.parent_session_id,
                "attention_reason": &s.attention_reason,
                "active_objective_ids": &entry.active_objective_ids,
                "last_activity_at": (!is_active).then_some(s.last_activity_at),
                "active_activation_ids": (!is_active).then_some(&entry.active_activation_ids),
            })
        })
        .collect::<Vec<_>>();
    let encoded = serde_json::to_vec(&items).expect("Session directory fingerprint serializes");
    format!("sha256:{:x}", Sha256::digest(encoded))
}

/// Keep whole named forms, including single-child sections (get_path unwraps
/// those). Updates are relative to the immutable seed, never to earlier steps.
fn named_form<'a>(tree: &'a SExpr, name: &str) -> Option<&'a SExpr> {
    let SExpr::List(items) = tree else {
        return None;
    };
    crate::sexpr::find_sub_idx_in_list(items, name).map(|i| &items[i])
}

fn form_name(form: &SExpr) -> Option<&str> {
    let SExpr::List(items) = form else {
        return None;
    };
    match items.first()? {
        SExpr::Atom(name) => Some(name),
        _ => None,
    }
}

fn scheduler_thread_id(row: &SExpr) -> Option<&str> {
    match (form_name(row), row.get_path(&["id"])?) {
        (Some("thread"), SExpr::Atom(id)) if !id.is_empty() => Some(id),
        _ => None,
    }
}

/// A changed scheduler replaces the whole field. Describe its current thread
/// order with literal rows and runs of identical seed rows. IDs are stable
/// across reordering, unlike positions in a previous evaluation.
pub(super) fn compact_thread_scheduler(seed: &SExpr, current: &SExpr) -> Option<SExpr> {
    let SExpr::List(old) = named_form(seed, "threads")? else {
        return None;
    };
    let SExpr::List(sections) = current else {
        return None;
    };
    let idx = crate::sexpr::find_sub_idx_in_list(sections, "threads")?;
    let current_threads = &sections[idx];
    let SExpr::List(rows) = current_threads else {
        return None;
    };
    let mut positions = HashMap::with_capacity(old.len());
    for (i, row) in old.iter().enumerate().skip(1) {
        if positions.insert(scheduler_thread_id(row)?, i).is_some() {
            return None;
        }
    }
    let mut seen = HashSet::with_capacity(rows.len());
    for row in rows.iter().skip(1) {
        if !seen.insert(scheduler_thread_id(row)?) {
            return None;
        }
    }

    let mut encoded = Vec::new();
    let mut i = 1;
    let mut reused = false;
    while i < rows.len() {
        let id = scheduler_thread_id(&rows[i])?;
        if let Some(&start) = positions.get(id) {
            let count = rows[i..]
                .iter()
                .zip(&old[start..])
                .take_while(|(a, b)| a == b)
                .count();
            if count > 0 {
                let mut ids = vec![delta_atom(id)];
                if count > 1 {
                    ids.push(delta_atom(scheduler_thread_id(&rows[i + count - 1])?));
                }
                encoded.push(delta_list("seed-threads", ids));
                reused = true;
                i += count;
                continue;
            }
        }
        encoded.push(rows[i].clone());
        i += 1;
    }
    if !reused {
        return None;
    }
    let compact = delta_list("threads", encoded);
    if compact.to_string().len() >= current_threads.to_string().len() {
        return None;
    }
    // Preserve the current queue, groups and any future scheduler fields.
    let mut scheduler = Vec::with_capacity(sections.len());
    scheduler.extend_from_slice(&sections[..idx]);
    scheduler.push(compact);
    scheduler.extend_from_slice(&sections[idx + 1..]);
    Some(SExpr::List(scheduler))
}

pub(super) struct DeltaEvaluation {
    pub(super) visibility: Option<delta_refresh::SessionVisibility>,
    pub(super) forms: Vec<SExpr>,
    pub(super) mind: MindAdditions,
    pub(super) patch: Option<EvaluationPatch>,
    pub(super) late: LateInbox,
    pub(super) refreshed_directory: bool,
}

impl DeltaEvaluation {
    pub(super) fn has_maintenance_directive(&self) -> bool {
        let Some(directive) = self
            .forms
            .iter()
            .find(|form| form_name(form) == Some("evaluation-environment"))
            .and_then(|env| named_form(env, "runtime-directive"))
        else {
            return false;
        };
        matches!(directive.get_path(&["kind"]), Some(SExpr::Atom(kind)) if kind == "critical-maintenance")
            && matches!(directive.get_path(&["description"]), Some(SExpr::Atom(text)) if text == CRITICAL_MAINTENANCE_PROMPT)
    }

    pub(super) fn reports_pressure(&self, current: &str) -> bool {
        self.forms
            .iter()
            .find(|form| form_name(form) == Some("kernel"))
            .is_some_and(|kernel| match named_form(kernel, "context-pressure") {
                None => matches!(current, "normal" | "notice"),
                Some(row) => matches!(row.get_path(&["level"]), Some(SExpr::Atom(level))
                    if level == current || (level == "normal" && current == "notice")),
            })
    }
}

/// Bind a late warning only to this request's replaceable state. Never
/// rewrite a historical input (which may itself contain quoted forms), or
/// let the compact provider representation become the durable logical step.
pub(super) fn bind_late_warning(
    base: &Message,
    entry: &PromptCacheStructuredDelta,
    current: &str,
) -> Option<(Message, String)> {
    if base.name.as_deref()? != crate::llm::MODEL_DELTA_TAIL_NAME
        || entry.kind != PromptCacheDeltaKind::TurnEntry
    {
        return None;
    }
    let view = crate::sexpr::parse(current).ok()?;
    let warning = named_form(named_form(&view, "kernel")?, "context-pressure")?;
    if warning.get_path(&["level"])? != &delta_atom("warning") {
        return None;
    }
    let bind = |body: &str| {
        let mut form = crate::sexpr::parse(body.trim()).ok()?;
        if form_name(&form)? != "context-delta"
            || form.get_path(&["operation"])? != &delta_atom("set-active-evaluation")
        {
            return None;
        }
        let SExpr::List(kernel) = form.get_path_mut(&["kernel"])? else {
            return None;
        };
        kernel.retain(|row| {
            !matches!(
                form_name(row),
                Some("context-pressure" | "patch-context-pressure")
            )
        });
        kernel.push(warning.clone());
        Some(form.to_string())
    };
    let mut text = segmented_model_text(base)?;
    let tail = text.parts.iter_mut().rev().find(|p| {
        !p.text
            .trim_start()
            .starts_with("(current-response-annotations ")
    })?;
    if tail.cache_boundary_after || tail.cache_boundary_candidate_after {
        return None;
    }
    tail.text = format!("\n{}", bind(&tail.text)?);
    let mut updated = base.clone();
    updated.content = serde_json::to_string(&text).ok()?;
    Some((updated, bind(&entry.text)?))
}

pub(super) fn acknowledge_pressure_recovery(
    forms: &mut [SExpr],
    history: &[PromptCacheStructuredDelta],
) {
    let Some(previous) = history
        .iter()
        .rev()
        .find(|d| d.kind == PromptCacheDeltaKind::TurnEntry)
    else {
        return;
    };
    if !previous.text.contains("(level warning)") {
        return;
    }
    let Ok(last) = crate::sexpr::parse(&previous.text) else {
        return;
    };
    if last.get_path(&["kernel", "context-pressure", "level"]) != Some(&delta_atom("warning")) {
        return;
    }
    if let Some(kernel) = forms.iter_mut().find(|f| form_name(f) == Some("kernel")) {
        if named_form(kernel, "context-pressure").is_none() {
            if let SExpr::List(fields) = kernel {
                fields.push(delta_list(
                    "context-pressure",
                    vec![delta_pair("level", delta_atom("normal"))],
                ));
            }
        }
    }
}

pub(super) fn current_evaluation_forms(
    seed: &Message,
    current: &Message,
    prefix: &str,
    expected_inbox_prefix: Option<usize>,
    advance: Option<(u64, u64)>,
    refresh: Option<(&PromptCacheTransportSeed, &SessionDeltaCacheRequest<'_>)>,
) -> Option<DeltaEvaluation> {
    let base = parse_context_sexpr_body(seed, prefix).ok()?;
    let view = parse_context_sexpr_body(current, prefix).ok()?;
    let mut late = LateInbox::default();
    if let Some(count) = expected_inbox_prefix {
        // Every old row, including its order, references and preview, must
        // survive unchanged. A later causal frontier may fill verified gaps.
        let (SExpr::List(before), SExpr::List(now)) =
            (named_form(&base, "inbox")?, named_form(&view, "inbox")?)
        else {
            return None;
        };
        if before.len() != count + 1 {
            return None;
        }
        let preserves_prefix = now.starts_with(before);
        if advance.is_none() {
            let prior = named_form(&base, "observation-state")?;
            let current = named_form(&view, "observation-state")?;
            if prior != current {
                return None;
            }
        }
        if !preserves_prefix {
            // Directory activity and Mind additions may be proved together.
            // Inserting older Inbox rows is a separate order proof that
            // assumes an unchanged observation-state and Mind.
            if advance.is_some() {
                return None;
            }
            let (seed, req) = refresh?;
            late = LateInbox::prove(&before[1..], &now[1..], seed, req)?;
        }
    }
    // Changed non-appendable sections invalidate the seed. In particular,
    // never replay an old principal, model capability set or Mind revision.
    for name in [
        "protocol",
        "custom",
        "evaluation-profile",
        "cognitive-capabilities",
    ] {
        if named_form(&view, name) != named_form(&base, name) {
            return None;
        }
    }
    let old = named_form(&base, "kernel")?;
    let new = named_form(&view, "kernel")?;
    let (SExpr::List(old_fields), SExpr::List(new_fields)) = (old, new) else {
        return None;
    };
    for name in [
        "context",
        "active-session",
        "active-principal",
        "parent-session",
        "execution-targets",
    ] {
        if named_form(new, name) != named_form(old, name) {
            return None;
        }
    }
    let mut forms = Vec::new();
    let mind = match advance {
        Some((from, to)) => MindAdditions::project(
            &base,
            &view,
            from,
            to,
            refresh.map_or(0, |(_, req)| req.retired_observation_ids.len()),
        )?,
        None => {
            if named_form(&base, "mind") != named_form(&view, "mind")
                || named_form(old, "version") != named_form(new, "version")
            {
                return None;
            }
            MindAdditions::default()
        }
    };
    let mut changed = Vec::new();
    // The renderer elides these lists exactly when empty. Explicitly replace
    // the seed's old lists so finished peers do not remain visible. Missing
    // fields without a defined empty representation still require a rebase.
    for field in old_fields.iter().skip(1) {
        let name = form_name(field)?;
        if named_form(new, name).is_none() {
            // An alert in the immutable seed must not stay in force after
            // recovery. Other quiet evaluations omit the field entirely.
            if name == "context-pressure" && field.get_path(&["level"])? == &delta_atom("warning") {
                changed.push(delta_list(
                    name,
                    vec![delta_pair("level", delta_atom("normal"))],
                ));
                continue;
            }
            if name == "thread-scheduler" {
                // Clear only the canonical scheduler projection. An unfamiliar
                // scheduler may carry state with different replacement rules.
                let SExpr::List(rows) = field else {
                    return None;
                };
                let sections = ["threads", "thread-groups", "queue"];
                if rows.len() != sections.len() + 1
                    || !sections.iter().all(|key| named_form(field, key).is_some())
                {
                    return None;
                }
                changed.push(delta_list(
                    name,
                    sections.map(|key| delta_list(key, Vec::new())).to_vec(),
                ));
                continue;
            }
            if !matches!(
                name,
                "concurrent-activations" | "background-tasks" | "objectives" | "work-assignments"
            ) {
                return None;
            }
            changed.push(delta_list(name, Vec::new()));
        }
    }
    for field in new_fields.iter().skip(1) {
        let name = form_name(field)?;
        let previous = named_form(old, name);
        if name == "context-pressure" || previous != Some(field) {
            let compact = if name == "thread-scheduler" {
                previous.and_then(|seed| compact_thread_scheduler(seed, field))
            } else {
                None
            };
            changed.push(compact.unwrap_or_else(|| field.clone()));
        }
    }
    for name in ["observation-state", "session-directory"] {
        if named_form(&view, name) != named_form(&base, name) {
            forms.push(named_form(&view, name)?.clone());
        }
    }
    forms.push(delta_list("kernel", changed));
    forms.push(named_form(&view, "evaluation-environment")?.clone());
    forms.push(named_form(&view, "evaluate")?.clone());
    let refreshed_directory = refresh.is_some_and(|(seed, req)| {
        seed.session_directory_fingerprint
            .as_deref()
            .is_some_and(|fp| fp != req.session_directory_fingerprint)
            && delta_refresh::directory_extends(&base, &view, req.session_id)
    });
    let patch = evaluation_patch(&base, &view, refreshed_directory);
    let visibility =
        delta_refresh::SessionVisibility::from_view(&view).filter(|scope| scope.covers(&base));
    Some(DeltaEvaluation {
        visibility,
        forms,
        mind,
        patch,
        late,
        refreshed_directory,
    })
}

// The canonical serializer emits one part per authorized Inbox observation.
// Only move the direct metadata child, never a matching string in its body.
// This tail belongs to the current physical request, not to a seed or step.
pub(super) fn delta_context_projection(
    full: &Message,
) -> Result<(Message, Option<ModelTextPart>), DynError> {
    if !full.content.contains("(response-annotation-receipt ") {
        return Ok((full.clone(), None));
    }
    let mut context = segmented_model_text(full).ok_or("Missing segmented Context")?;
    let mut sources = Vec::new();
    for part in &mut context.parts {
        if !part.text.starts_with(" (observation ")
            || !part.text.contains("(response-annotation-receipt ")
        {
            continue;
        }
        let mut row = crate::sexpr::parse(part.text.trim_start())?;
        if let Some(receipt) = take_annotation_receipt(&mut row) {
            let reference = named_form(&row, "ref").ok_or("Receipt without a source reference")?;
            sources.push(delta_list("source", vec![reference.clone(), receipt]));
            part.text = format!(" {row}");
        }
    }
    if sources.is_empty() {
        return Ok((full.clone(), None));
    }
    let tail = ModelTextPart {
        text: format!("\n{}", annotation_tail(sources)),
        cache_boundary_after: false,
        cache_boundary_candidate_after: false,
    };
    Ok((segmented_text_message("user", context)?, Some(tail)))
}

/// Share only identical, verified scope and zero diagnostics within THIS
/// request. Keep all source IDs, sequences, dispositions and accepted records
/// beside their own reference. The Full projection and ledger are unchanged.
pub(super) fn annotation_tail(mut sources: Vec<SExpr>) -> SExpr {
    const COMMON: [&str; 7] = [
        "version",
        "protocol",
        "execution",
        "generation",
        "diagnostic-count",
        "omitted-diagnostics",
        "truncated",
    ];
    let common = |source: &SExpr| -> Option<Vec<SExpr>> {
        let receipt = named_form(source, "response-annotation-receipt")?;
        if !matches!(receipt.get_path(&["state"])?, SExpr::Atom(value) if value=="accepted" || value=="none_accepted")
            || receipt.get_path(&["truncated"])? != &delta_atom("false")
            || receipt.get_path(&["diagnostic-count"])? != &delta_atom("0")
            || receipt.get_path(&["omitted-diagnostics"])? != &delta_atom("0")
            || receipt.get_path(&["protocol"])? != &delta_atom("on")
        {
            return None;
        }
        COMMON
            .iter()
            .map(|name| named_form(receipt, name).cloned())
            .collect()
    };
    if sources.len() > 1 {
        if let Some(mut shared) = common(&sources[0]).filter(|first| {
            sources[1..]
                .iter()
                .all(|row| common(row).as_ref() == Some(first))
        }) {
            // Preserve the exact Event ID and sequence. Only factor out
            // identifiers proved equal for every canonical receipt. A
            // retry has its own attempt and keeps its distinct activation.
            let identities = sources.iter().all(|source| {
                let Some(receipt) = named_form(source, "response-annotation-receipt") else {
                    return false;
                };
                matches!((
                    receipt.get_path(&["version"]),
                    receipt.get_path(&["source-event"]),
                    receipt.get_path(&["model-attempt"]),
                    receipt.get_path(&["activation"]),
                ), (Some(SExpr::Atom(v)), Some(SExpr::Atom(id)), Some(SExpr::Atom(attempt)), Some(SExpr::Atom(active)))
                    if v == "1" && !active.is_empty() && attempt.starts_with("work_")
                    && id.strip_prefix("call_") == Some(attempt.as_str()))
            });
            if identities {
                shared.push(delta_pair("identity-encoding", delta_atom(
                    "model-attempt is source-event without call_. Omitted activation equals model-attempt.",
                )));
            }
            for source in &mut sources {
                let same_activation = identities
                    && source.get_path(&["response-annotation-receipt", "activation"])
                        == source.get_path(&["response-annotation-receipt", "model-attempt"]);
                if let Some(SExpr::List(fields)) =
                    source.get_path_mut(&["response-annotation-receipt"])
                {
                    fields.retain(|field| {
                        form_name(field).is_none_or(|name| {
                            !COMMON.contains(&name)
                                && !(identities && name == "model-attempt")
                                && !(same_activation && name == "activation")
                        })
                    });
                }
            }
            sources.insert(0, delta_list("fields-shared-by-each-receipt", shared));
        }
    }
    delta_list("current-response-annotations", sources)
}

fn take_annotation_receipt(row: &mut SExpr) -> Option<SExpr> {
    let SExpr::List(fields) = row else {
        return None;
    };
    let index = crate::sexpr::find_sub_idx_in_list(fields, "response-annotation-receipt")?;
    Some(fields.remove(index))
}

pub(in crate::orchestrator::orchestrator) fn structured_context_delta_message(
    context_message: &Message,
    deltas: &[PromptCacheStructuredDelta],
    receipt_tail: Option<&ModelTextPart>,
) -> Result<Message, DynError> {
    encode_delta_message(context_message, deltas.iter(), receipt_tail, None, None)
}

/// Keep a separate, immutable item for each fact throughout the seed's life.
/// The current evaluation replaces sections of the seed, never the previous
/// evaluation. Remove superseded states *before* resolving thread references.
/// Doing this from step one avoids changing the prefix at a pressure threshold.
pub(super) fn split_state_delta_message(
    context_message: &Message,
    deltas: &[PromptCacheStructuredDelta],
    receipt_tail: Option<&ModelTextPart>,
    routing_scope: &str,
    patch: Option<&PromptCacheStructuredDelta>,
) -> Result<Message, DynError> {
    split_state_with_activity(
        context_message,
        deltas,
        receipt_tail,
        routing_scope,
        patch,
        None,
    )
}

pub(super) fn split_state_with_activity(
    context_message: &Message,
    deltas: &[PromptCacheStructuredDelta],
    receipt_tail: Option<&ModelTextPart>,
    routing_scope: &str,
    patch: Option<&PromptCacheStructuredDelta>,
    peers: Option<&SessionActivity>,
) -> Result<Message, DynError> {
    let current = deltas.iter().enumerate().filter_map(|(i, delta)| {
        if delta.kind != PromptCacheDeltaKind::TurnEntry {
            Some(delta)
        } else {
            (i + 1 == deltas.len()).then_some(patch.unwrap_or(delta))
        }
    });
    encode_delta_message(
        context_message,
        current,
        receipt_tail,
        Some((routing_scope, deltas, peers)),
        None,
    )
}

/// A bounded emergency projection has a different Inbox, sometimes on every
/// sizing pass. Keep only the physical order of a verified ordinary candidate.
/// No seed bytes, historical deltas or access decisions are inherited.
pub(super) fn split_maintenance_message(
    snapshot: &Message,
    receipts: Option<&ModelTextPart>,
    scope: &str,
    mind_prefix: Option<bool>,
) -> Result<Message, DynError> {
    encode_delta_message(
        snapshot,
        std::iter::empty(),
        receipts,
        Some((scope, &[], None)),
        mind_prefix,
    )
}

/// Compute from the two views already parsed for admission. Never parse a
/// second copy of a large Mind just to compress the volatile item.
pub(super) struct EvaluationPatch {
    pub(super) peers: Option<SessionActivity>,
    pub(super) stable_schedule: bool,
    unchanged_execution: Option<SExpr>,
    activity: Option<SExpr>,
    evaluation: SExpr,
    activation: Option<SExpr>,
    same_model_selection: bool,
    live: delta_state::LiveFields,
}

impl EvaluationPatch {
    pub(super) fn preserve_execution(&mut self, forms: &mut [SExpr]) {
        let Some(scheduler) = self.unchanged_execution.take() else {
            return;
        };
        if let Some(SExpr::List(kernel)) = forms.iter_mut().find(|f| form_name(f) == Some("kernel"))
        {
            kernel.push(scheduler);
        }
    }
}

fn activity_patch(base: &SExpr, view: &SExpr) -> Option<SExpr> {
    let id = base.get_path(&["kernel", "active-session"])?;
    let SExpr::Atom(value) = id else { return None };
    if value.is_empty() {
        return None;
    }
    let SExpr::List(old) = named_form(base, "session-directory")? else {
        return None;
    };
    let SExpr::List(new) = named_form(view, "session-directory")? else {
        return None;
    };
    if old.len() != new.len() || old == new {
        return None;
    }
    let mut activity = None;
    for (a, b) in old.iter().zip(new).skip(1) {
        if form_name(a) != Some("session")
            || form_name(b) != Some("session")
            || a.get_path(&["id"])? != b.get_path(&["id"])?
        {
            return None;
        }
        if a.get_path(&["id"])? == id {
            if activity.is_some() {
                return None;
            }
            activity = Some(seed_field_patch(
                a,
                b,
                "patch-session",
                &["id", "last-activity", "active-activations"],
            )?);
        } else if a != b {
            return None;
        }
    }
    activity
}

fn evaluation_patch(
    base: &SExpr,
    view: &SExpr,
    refreshed_directory: bool,
) -> Option<EvaluationPatch> {
    // On a verified directory refresh send the full current directory,
    // without also repeating identical evaluation instructions.
    let activity = if refreshed_directory {
        None
    } else {
        Some(activity_patch(base, view)?)
    };
    let evaluation = seed_field_patch(
        named_form(base, "evaluate")?,
        named_form(view, "evaluate")?,
        "patch-evaluate",
        &["activation", "thread", "root-input"],
    )?;
    let activation = base
        .get_path(&["kernel", "current-activation"])
        .and_then(|old| {
            let new = view.get_path(&["kernel", "current-activation"])?;
            if old == new || form_name(old)? != "current-activation" {
                return None;
            }
            seed_field_patch(
                old,
                new,
                "patch-current-activation",
                &["id", "trigger", "signal-batch"],
            )
            .or_else(|| {
                // Across turns the root changes too. Keep the new root literal
                // and require the same principal, model and supervision.
                seed_field_patch(
                    old,
                    new,
                    "patch-current-activation",
                    &["id", "root-turn", "trigger", "signal-batch"],
                )
            })
        });
    let selection = |tree| {
        named_form(tree, "evaluation-environment")
            .and_then(|env| named_form(env, "model-selection"))
    };
    let same_model_selection = selection(base).is_some_and(|old| selection(view) == Some(old));
    Some(EvaluationPatch {
        stable_schedule: delta_execution::stable_schedule(base, view),
        unchanged_execution: delta_execution::unchanged_execution(base, view),
        // Reconstruct earlier activity even when all peers are now idle.
        peers: SessionActivity::between(base, view),
        activity,
        evaluation,
        activation,
        same_model_selection,
        live: delta_state::LiveFields::between(base, view),
    })
}

/// Only the last, separately transmitted evaluation may use this shorthand.
/// Durable lineage keeps the complete step, including its return binding.
pub(super) fn compact_split_evaluation(
    patch: EvaluationPatch,
    candidate: &PromptCacheStructuredDelta,
) -> Option<PromptCacheStructuredDelta> {
    if candidate.kind != PromptCacheDeltaKind::TurnEntry {
        return None;
    }
    let mut step = crate::sexpr::parse(&candidate.text).ok()?;
    if form_name(&step) != Some("context-delta")
        || step.get_path(&["operation"])? != &delta_atom("set-active-evaluation")
    {
        return None;
    }
    if let Some(activation) = patch.activation {
        *step.get_path_mut(&["kernel", "current-activation"])? = activation;
    }
    if patch.same_model_selection {
        *step.get_path_mut(&["evaluation-environment", "model-selection"])? =
            delta_pair("model-selection", delta_atom("same-as-seed"));
    }
    patch.live.apply(&mut step);
    let SExpr::List(fields) = &mut step else {
        return None;
    };
    let directory = crate::sexpr::find_sub_idx_in_list(fields, "session-directory")?;
    let evaluate = crate::sexpr::find_sub_idx_in_list(fields, "evaluate")?;
    if let Some(activity) = patch.activity {
        fields[directory] = activity;
    }
    fields[evaluate] = patch.evaluation;
    fields.insert(1, delta_pair("patch-encoding", delta_atom(
        "patch-X overrides only listed fields of seed X (session and thread by id). same-as-seed copies that seed field.",
    )));
    let text = step.to_string();
    if text.len() >= candidate.text.len() {
        return None;
    }
    Some(PromptCacheStructuredDelta {
        text,
        ..candidate.clone()
    })
}

/// Restrict the wire shorthand to an exact replacement of named fields.
/// Missing fields, duplicates, reordering and changes to any other field
/// (including instructions, supervision or tool policy) require a full form.
fn seed_field_patch(seed: &SExpr, current: &SExpr, tag: &str, keys: &[&str]) -> Option<SExpr> {
    let (SExpr::List(old), SExpr::List(new)) = (seed, current) else {
        return None;
    };
    if old.len() != new.len() || old.first() != new.first() {
        return None;
    }
    let mut seen = HashSet::new();
    let mut kept = Vec::with_capacity(keys.len());
    for (a, b) in old.iter().zip(new).skip(1) {
        let key = form_name(b)?;
        if !seen.insert(key) || key != form_name(a)? {
            return None;
        }
        if keys.contains(&key) {
            kept.push(b.clone());
        } else if a != b {
            return None;
        }
    }
    (kept.len() == keys.len()).then(|| delta_list(tag, kept))
}

/// Only the last set-active-evaluation applies, relative to the original
/// seed. In Chat or when strict append exceeds admission, discard only
/// superseded evaluations. Never drop a receipt, change the durable lineage
/// or remove the current evaluation (including its physical return binding).
pub(super) fn compact_delta_message(
    context_message: &Message,
    deltas: &[PromptCacheStructuredDelta],
    receipt_tail: Option<&ModelTextPart>,
) -> Result<Option<Message>, DynError> {
    let Some((current, history)) = deltas.split_last() else {
        return Ok(None);
    };
    if current.kind != PromptCacheDeltaKind::TurnEntry
        || !history
            .iter()
            .any(|d| d.kind == PromptCacheDeltaKind::TurnEntry)
    {
        return Ok(None);
    }
    let kept = history
        .iter()
        .filter(|d| d.kind != PromptCacheDeltaKind::TurnEntry);
    encode_delta_message(
        context_message,
        kept.chain(std::iter::once(current)),
        receipt_tail,
        None,
        None,
    )
    .map(Some)
}

// The durable evaluation is self-contained relative to the seed. Only the
// final wire pass knows which older evaluations survived budget compaction.
// Remember at most one scheduler's literal rows, never the entire history.
#[derive(Default)]
struct WireThreadRows {
    rows: HashMap<String, SExpr>,
    explained: bool,
}

impl WireThreadRows {
    fn encode(&mut self, text: &str) -> Option<String> {
        let previous = std::mem::take(&mut self.rows);
        if !text.contains("(thread-scheduler ") {
            return None;
        }
        let mut form = crate::sexpr::parse(text).ok()?;
        let SExpr::List(rows) = form.get_path_mut(&["kernel", "thread-scheduler", "threads"])?
        else {
            return None;
        };
        let mut next = HashMap::with_capacity(rows.len());
        let mut seed_refs = false;
        let mut changed = false;
        for row in rows.iter_mut().skip(1) {
            if form_name(row) == Some("seed-threads") {
                seed_refs = true;
                continue;
            }
            let id = scheduler_thread_id(row)?.to_owned();
            let full = if previous.get(&id) == Some(row) {
                changed = true;
                std::mem::replace(row, delta_pair("prior-thread", delta_atom(&id)))
            } else {
                row.clone()
            };
            if next.insert(id, full).is_some() {
                return None;
            }
        }
        self.rows = next;
        if !self.explained && (seed_refs || changed) {
            let SExpr::List(fields) = &mut form else {
                return None;
            };
            fields.insert(1, delta_pair("thread-encoding", delta_atom(
                "Each threads list replaces membership in order. (seed-threads A [B]) copies seed rows from ID A through B inclusive, or A alone. (prior-thread A) copies the last full thread row with ID A in earlier deltas. Omitted rows are absent.",
            )));
            self.explained = true;
            changed = true;
        }
        changed.then(|| form.to_string())
    }
}

// A transport stride, never an eligibility limit. Close *whole* serializer
// rows so that later edits cannot move an earlier boundary.
const SEED_STRIDE: usize = 32 * 1024;

fn long_mind_parts(
    state_and_mind: &ModelTextPart,
    inbox_bytes: usize,
) -> Option<(String, String, String)> {
    if state_and_mind.text.len() <= inbox_bytes
        || state_and_mind.text.len() < SEED_STRIDE
        || !state_and_mind.cache_boundary_candidate_after
        || state_and_mind.cache_boundary_after
    {
        return None;
    }
    // Parse only the serializer-owned section between Inbox and the dynamic
    // tail. Never locate a section by matching text in a document or a tool result.
    let middle = state_and_mind.text.strip_prefix(')')?;
    let sections = crate::sexpr::parse(&format!("(sections{middle})")).ok()?;
    let SExpr::List(ref fields) = sections else {
        return None;
    };
    let [_, state, mind] = fields.as_slice() else {
        return None;
    };
    if form_name(state) != Some("observation-state") || form_name(mind) != Some("mind") {
        return None;
    }
    let SExpr::List(rows) = mind else { return None };
    let rendered = format!(" {mind}");
    // Compare the serialized sections of the immutable seed, excluding
    // observation-state and all later deltas. Keep canonical order on ties.
    if rendered.len() <= inbox_bytes {
        return None;
    }
    let state_text = middle.strip_suffix(&rendered)?;
    let mut end = " (mind".len();
    let mut cut = 0;
    let mut closing_version = None;
    for frame in rows
        .iter()
        .skip(1)
        .take_while(|r| form_name(r) == Some("frame"))
    {
        let next = end + 1 + frame.to_string().len();
        // Close a crossed stride at the end of its contiguous, unedited
        // creation batch. This avoids re-sending part of a stable batch with
        // each new Inbox. Appends from later commits cannot extend that cut
        // until they cross the next stride. Never infer a batch from an ID.
        if next / SEED_STRIDE > end / SEED_STRIDE {
            cut = next;
            closing_version = delta_mind::first_version(frame);
        } else if let Some(v) = closing_version {
            if delta_mind::first_version(frame) == Some(v) {
                cut = next;
            } else {
                closing_version = None;
            }
        }
        end = next;
    }
    if cut == 0 {
        return None;
    }
    Some((
        rendered[..cut].to_owned(),
        rendered[cut..].to_owned(),
        state_text.to_owned(),
    ))
}

#[test]
fn seed_closes_only_the_remaining_whole_frames_of_the_same_creation_batch() {
    let body = "\u{56fe}".repeat(SEED_STRIDE / 3);
    let part = |tail: &str| {
        ModelTextPart {
        text:format!(") (observation-state) (mind (frame (id a) (v1 41) (body {body})) (frame (id b) (v1 41)) {tail} (relations (relation a extends b 41)))"),
        cache_boundary_candidate_after:true,
        cache_boundary_after:false,
    }
    };
    let later = part("(frame (id c) (v1 42)) (frame (id placed) (v1 41))");
    let revised = part("(frame (id c) (revision 2) (created-version 41) (updated-version 42))");
    let (head, rest, state) = long_mind_parts(&later, 0).unwrap();
    assert_eq!(head, long_mind_parts(&revised, 0).unwrap().0);
    assert!(head.ends_with("(frame (id b) (v1 41))"));
    assert!(rest.starts_with(" (frame (id c)"));
    assert!(rest.contains("placed"));
    assert_eq!(later.text, format!("){state}{head}{rest}"));
    let mind_bytes = head.len() + rest.len();
    assert!(long_mind_parts(&later, mind_bytes).is_none());
    assert!(long_mind_parts(&later, mind_bytes - 1).is_some());
    let smaller = ModelTextPart {
        text: later.text.replace(&body, "small"),
        ..later
    };
    assert!(long_mind_parts(&smaller, 0).is_none());
}

// Reconstruct from this request's authorized view only. No old row, even
// one with the same id, can enter a new seed via the segmentation path.
fn closed_seed_parts(
    context: &SegmentedModelText,
    previous_mind_prefix: Option<bool>,
) -> Option<(Vec<String>, bool)> {
    let [protocol, inbox, rest @ ..] = context.parts.as_slice() else {
        return None;
    };
    if inbox.text != " (inbox" {
        return None;
    }
    let (observations, remaining) = rest.split_at(
        rest.iter()
            .take_while(|p| {
                p.cache_boundary_candidate_after && p.text.starts_with(" (observation ")
            })
            .count(),
    );
    let row_bytes = observations.iter().map(|p| p.text.len()).sum::<usize>();
    // Count the leading space and both parentheses on both sides.
    let inbox_bytes = inbox.text.len() + row_bytes + ")".len();
    let mind = match (remaining, previous_mind_prefix) {
        ([state_and_mind, _], Some(true)) => long_mind_parts(state_and_mind, 0),
        ([state_and_mind, _], None) => long_mind_parts(state_and_mind, inbox_bytes),
        _ => None,
    };
    if mind.is_none() && row_bytes < SEED_STRIDE {
        return None;
    }
    let mut parts = Vec::new();
    let mind_prefix = mind.is_some();
    let (mut chunk, tail) = if let Some((head, suffix, state)) = mind {
        parts.push(format!("{}{head}", protocol.text));
        (suffix, format!("){state}{}", remaining[1].text))
    } else {
        (
            protocol.text.clone(),
            remaining
                .iter()
                .map(|p| p.text.as_str())
                .collect::<String>(),
        )
    };
    chunk.push_str(&inbox.text);
    let mut bytes = 0;
    for row in observations {
        chunk.push_str(&row.text);
        let next = bytes + row.text.len();
        if next / SEED_STRIDE > bytes / SEED_STRIDE {
            parts.push(std::mem::take(&mut chunk));
        }
        bytes = next;
    }
    chunk.push_str(&tail);
    parts.push(chunk);
    Some((parts, mind_prefix))
}

fn encode_delta_message<'a>(
    context_message: &Message,
    deltas: impl Iterator<Item = &'a PromptCacheStructuredDelta>,
    receipt_tail: Option<&ModelTextPart>,
    split: Option<(
        &str,
        &[PromptCacheStructuredDelta],
        Option<&SessionActivity>,
    )>,
    previous_mind_prefix: Option<bool>,
) -> Result<Message, DynError> {
    let split_contract = split.map(|(contract, _, _)| contract);
    let context = segmented_model_text(context_message)
        .ok_or("Structured ContextDelta transport requires a segmented Context message")?;
    let mut parts = Vec::with_capacity(2 + deltas.size_hint().0);
    let fixed = |text| ModelTextPart {
        text,
        cache_boundary_after: true,
        cache_boundary_candidate_after: false,
    };
    // Physical boundaries are stable for the lifetime of the canonical seed.
    let mind_prefix = if let Some((items, has_mind)) =
        split_contract.and_then(|_| closed_seed_parts(&context, previous_mind_prefix))
    {
        parts.extend(items.into_iter().map(fixed));
        has_mind
    } else {
        parts.push(fixed(context.visible_text()));
        false
    };
    let seed_parts = parts.len();
    let mut thread_rows = WireThreadRows::default();
    let mut observation_fields = super::projection::ObservationFields::default();
    // A later receipt can change or disappear. Never let its presence
    // determine how we encode an earlier immutable tool block.
    let mut receipts = split_contract.map(|_| delta_receipts::Sources::default());
    let mut explained_mind = false;
    for (index, delta) in deltas.enumerate() {
        let encoded = match delta.kind {
            PromptCacheDeltaKind::Observation | PromptCacheDeltaKind::ToolOutput => {
                observation_fields.append_with(&delta.text, |tree| {
                    receipts
                        .as_mut()
                        .is_some_and(|sources| sources.project(delta, tree))
                })
            }
            PromptCacheDeltaKind::TurnEntry => thread_rows.encode(&delta.text),
            PromptCacheDeltaKind::MindAppend if !explained_mind => {
                explained_mind = true;
                Some(delta.text.replacen("(context-delta ", "(context-delta (mind-encoding \"Apply append-mind blocks once in order. Latest to-version sets kernel.version, including when evaluation inherits seed. Append frames and relations to their respective lists. Sources preserve direct evidence and dependencies.\") ", 1))
            }
            _ => None,
        };
        let body = encoded.as_deref().unwrap_or(&delta.text);
        let text = if index == 0 {
            // Exactly one short rule per segment. Bare seeds and Full requests
            // pay nothing. Persist only semantic blocks, never this wire hint.
            format!("\n(context-delta (encoding {} \"Append inbox entries in order. Only the last set-active-evaluation applies: replace listed seed sections and named kernel fields; inherit omissions from the seed.\") {}",
                STRUCTURED_CONTEXT_DELTA_VERSION, body.strip_prefix("(context-delta ").ok_or("Invalid ContextDelta block")?)
        } else {
            format!("\n{body}")
        };
        let stable = split_contract.is_none() || delta.kind != PromptCacheDeltaKind::TurnEntry;
        parts.push(ModelTextPart {
            text,
            cache_boundary_after: stable,
            cache_boundary_candidate_after: stable,
        });
    }
    if let Some((_, history, peers)) = split {
        delta_execution::project_steps(&mut parts[seed_parts..], history, peers);
    }
    if let Some(tail) = receipt_tail {
        parts.push(
            receipts
                .and_then(|r| r.compact(tail))
                .unwrap_or_else(|| tail.clone()),
        );
    }
    // Replacing a seed changes its Inbox, not its routing cohort. Bind the
    // hint to the verified provider routing scope and the canonical
    // protocol prefix. This hint is never consulted for lineage admission.
    let prompt_cache_key = match split_contract {
        Some(contract) => {
            let scope = serde_json::to_vec(&(contract, context.prompt_cache_key))?;
            Some(format!("morphz-delta-v1-{:x}", Sha256::digest(scope)))
        }
        None => context.prompt_cache_key,
    };
    let mut message = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix,
            parts,
            prompt_cache_key,
        },
    )?;
    if split_contract.is_some() {
        message.name = Some(crate::llm::MODEL_DELTA_TAIL_NAME.into());
    }
    Ok(message)
}

pub(super) fn retired_by_trigger(event: &Event, version: u64, retired: &BTreeSet<String>) -> bool {
    if event.event_type != TYPE_TOOL_OUTPUT
        || retired.is_empty()
        || !context_tx_output_succeeded(event)
    {
        return false;
    }
    event
        .payload
        .get("text")
        .and_then(|v| v.as_str())
        .and_then(|s| serde_json::from_str::<crate::orchestrator::context::ContextCommit>(s).ok())
        .is_some_and(|tx| {
            tx.after_version == version
                && tx.before_version.checked_add(1) == Some(version)
                && tx
                    .changes
                    .iter()
                    .any(|c| c.operation == "retire" && retired.contains(&c.target))
        })
}

pub(in crate::orchestrator::orchestrator) fn prompt_cache_seed_requires_rebase(
    seed: &PromptCacheTransportSeed,
    retired_observation_ids: &BTreeSet<String>,
) -> bool {
    !seed
        .context_observation_ids
        .is_disjoint(retired_observation_ids)
        || seed
            .initial_deltas
            .iter()
            .any(|delta| delta.covers_retired_call(retired_observation_ids))
}

pub(in crate::orchestrator::orchestrator) fn active_prompt_cache_seed_deltas(
    seed: &PromptCacheTransportSeed,
    retired_observation_ids: &BTreeSet<String>,
) -> Vec<PromptCacheStructuredDelta> {
    seed.initial_deltas
        .iter()
        .filter(|delta| !retired_observation_ids.contains(&delta.observation_id))
        .cloned()
        .collect()
}

pub(in crate::orchestrator::orchestrator) fn delta_atom(value: impl ToString) -> SExpr {
    SExpr::Atom(value.to_string())
}

pub(in crate::orchestrator::orchestrator) fn delta_pair(name: &str, value: SExpr) -> SExpr {
    SExpr::List(vec![delta_atom(name), value])
}

pub(in crate::orchestrator::orchestrator) fn delta_list(
    name: &str,
    mut values: Vec<SExpr>,
) -> SExpr {
    let mut items = Vec::with_capacity(values.len() + 1);
    items.push(delta_atom(name));
    items.append(&mut values);
    SExpr::List(items)
}

pub(super) fn context_observation_is_reusable(observation: &ContextObservation) -> bool {
    !observation.protected && observation.retrievable && observation.freshness == Default::default()
}

pub(in crate::orchestrator::orchestrator) fn context_observation_supports_delta(
    observation: &ContextObservation,
) -> bool {
    // An appended observation has no seed state to inherit.
    context_observation_is_reusable(observation)
        && observation.usage.model_visible() == Default::default()
}

pub(in crate::orchestrator::orchestrator) fn extract_format_definition_refs_from_sexpr(
    node: &SExpr,
    refs: &mut BTreeSet<String>,
) {
    let SExpr::List(root_items) = node else {
        return;
    };
    for item in root_items {
        let SExpr::List(entries) = item else {
            continue;
        };
        if !matches!(
            entries.first(),
            Some(SExpr::Atom(head)) if head == "application-format-definitions"
        ) {
            continue;
        }
        for entry in entries.iter().skip(1) {
            if let Some(SExpr::Atom(id)) = entry.get_path(&["ref"]) {
                refs.insert(id.clone());
            }
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn extract_known_format_definition_refs(
    seed_message: &Message,
    context_message_prefix: &str,
    prior_deltas: &[PromptCacheStructuredDelta],
) -> BTreeSet<String> {
    let mut refs = BTreeSet::new();
    if let Ok(seed_tree) = parse_context_sexpr_body(seed_message, context_message_prefix) {
        extract_format_definition_refs_from_sexpr(&seed_tree, &mut refs);
    }
    for delta in prior_deltas {
        if !delta.text.contains("application-format-definitions") {
            continue;
        }
        if let Ok(tree) = crate::sexpr::parse(&delta.text) {
            extract_format_definition_refs_from_sexpr(&tree, &mut refs);
        }
    }
    refs
}

fn data_object_lookup<'a>(expr: &'a SExpr, key: &str) -> Option<&'a SExpr> {
    let SExpr::List(items) = expr else {
        return None;
    };
    if !matches!(items.first(), Some(SExpr::Atom(head)) if head == "object") {
        return None;
    }
    items.iter().skip(1).find_map(|entry| {
        let SExpr::List(parts) = entry else {
            return None;
        };
        if parts.len() != 3 || !matches!(parts.first(), Some(SExpr::Atom(head)) if head == "entry")
        {
            return None;
        }
        let is_key = matches!(
            &parts[1],
            SExpr::List(key_items)
                if matches!(
                    key_items.as_slice(),
                    [SExpr::Atom(head), SExpr::Atom(value)] if head == "string" && value == key
                )
        );
        is_key.then_some(&parts[2])
    })
}

fn format_definition_is_default_chat(entry: &SExpr) -> bool {
    if matches!(
        entry.get_path(&["format", "id"]),
        Some(SExpr::Atom(id)) if id == "morphz.chat" || id == "\"morphz.chat\""
    ) {
        return true;
    }
    let SExpr::List(items) = entry else {
        return false;
    };
    items.iter().skip(1).any(|child| {
        data_object_lookup(child, "format")
            .and_then(|fmt| data_object_lookup(fmt, "id"))
            .is_some_and(|id| {
                matches!(
                    id,
                    SExpr::List(parts)
                        if matches!(
                            parts.as_slice(),
                            [SExpr::Atom(head), SExpr::Atom(val)]
                                if head == "string"
                                    && (val == "morphz.chat" || val == "\"morphz.chat\"")
                        )
                )
            })
    })
}

pub(in crate::orchestrator::orchestrator) fn strip_known_format_definitions_from_deltas(
    deltas: &mut [PromptCacheStructuredDelta],
    known_refs: &mut BTreeSet<String>,
    omit_default_chat_format: bool,
) {
    for delta in deltas {
        if !delta.text.contains("application-format-definitions") {
            continue;
        }
        let Ok(mut tree) = crate::sexpr::parse(&delta.text) else {
            continue;
        };
        let SExpr::List(root_items) = &mut tree else {
            continue;
        };
        let mut changed = false;
        let mut retain_defs_node = true;
        for item in root_items.iter_mut() {
            let SExpr::List(entries) = item else {
                continue;
            };
            if !matches!(
                entries.first(),
                Some(SExpr::Atom(head)) if head == "application-format-definitions"
            ) {
                continue;
            }
            let head = entries.remove(0);
            let mut kept = vec![head];
            for entry in entries.drain(..) {
                if omit_default_chat_format && format_definition_is_default_chat(&entry) {
                    changed = true;
                    continue;
                }
                let ref_id = match entry.get_path(&["ref"]) {
                    Some(SExpr::Atom(id)) => Some(id.clone()),
                    _ => None,
                };
                if ref_id.as_ref().is_some_and(|id| known_refs.contains(id)) {
                    changed = true;
                    continue;
                }
                if let Some(id) = ref_id {
                    known_refs.insert(id);
                }
                kept.push(entry);
            }
            if kept.len() == 1 {
                retain_defs_node = false;
                changed = true;
            } else {
                *entries = kept;
            }
            break;
        }
        if !retain_defs_node {
            root_items.retain(|item| {
                !matches!(
                    item,
                    SExpr::List(entries)
                        if matches!(
                            entries.first(),
                            Some(SExpr::Atom(head)) if head == "application-format-definitions"
                        )
                )
            });
        }
        if changed {
            delta.text = tree.to_string();
        }
    }
}

fn prompt_cache_inbox_delta_text(
    observation: &ContextObservation,
    source: Option<SExpr>,
    known_format_refs: &mut BTreeSet<String>,
    omit_default_chat_format: bool,
) -> String {
    let mut fields = vec![delta_pair(
        "operation",
        delta_atom("append-inbox-observation"),
    )];
    if let Some(source) = source {
        fields.push(source);
    }
    let mut row = render_context_delta_observation(observation);
    take_annotation_receipt(&mut row);
    fields.push(delta_list("inbox-append", vec![row]));
    let (definitions, emitted_refs) =
        crate::orchestrator::context::render_session_io_definitions_excluding(
            std::slice::from_ref(observation),
            known_format_refs,
            omit_default_chat_format,
        );
    if let Some(definitions) = definitions {
        fields.push(definitions);
    }
    known_format_refs.extend(emitted_refs);
    delta_list("context-delta", fields).to_string()
}

pub(in crate::orchestrator::orchestrator) fn prompt_cache_structured_delta(
    assistant_call: &Event,
    call: &crate::llm::ToolCall,
    observation: &ContextObservation,
    source_observation: Option<&ContextObservation>,
    protocol: ResponseAnnotationProtocol,
    known_format_refs: &mut BTreeSet<String>,
    omit_default_chat_format: bool,
) -> Option<PromptCacheStructuredDelta> {
    if !context_observation_supports_delta(observation) {
        return None;
    }
    // Metadata cannot silently resurrect a retired or omitted call source.
    // Falling back preserves the actual output in the ordinary Full/FC path.
    if !protocol.is_off() && source_observation.is_none() {
        return None;
    }
    let attempt_id = assistant_call
        .payload
        .get("attempt_id")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let assistant_text = assistant_call
        .payload
        .get("text")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let mut source_fields = vec![
        delta_pair("attempt", delta_atom(attempt_id)),
        delta_pair("assistant-text", delta_atom(assistant_text)),
        delta_list(
            "tool-call",
            vec![
                delta_pair("id", delta_atom(&call.id)),
                delta_pair("name", delta_atom(&call.function.name)),
                delta_pair(
                    "arguments",
                    delta_atom(&crate::llm::model_tool_arguments(&call.function.arguments)),
                ),
            ],
        ),
    ];
    if !protocol.is_off() {
        source_fields.push(delta_pair(
            "ref",
            delta_atom(&source_observation?.reference),
        ));
    }
    let text = prompt_cache_inbox_delta_text(
        observation,
        Some(delta_list("source", source_fields)),
        known_format_refs,
        omit_default_chat_format,
    );
    Some(PromptCacheStructuredDelta {
        source_sequence: observation.sequence,
        observation_id: observation.id.clone(),
        source_observation_id: (!protocol.is_off()).then(|| source_observation.unwrap().id.clone()),
        kind: PromptCacheDeltaKind::ToolOutput,
        covered_assistant_call_id: Some(assistant_call.id.clone()),
        text,
    })
}

pub(in crate::orchestrator::orchestrator) fn prompt_cache_observation_delta(
    observation: &ContextObservation,
    known_format_refs: &mut BTreeSet<String>,
    omit_default_chat_format: bool,
    mind: &MindAdditions,
) -> Option<PromptCacheStructuredDelta> {
    if !mind.supports(observation) {
        return None;
    }
    Some(PromptCacheStructuredDelta {
        source_sequence: observation.sequence,
        observation_id: observation.id.clone(),
        source_observation_id: None,
        kind: PromptCacheDeltaKind::Observation,
        covered_assistant_call_id: None,
        text: prompt_cache_inbox_delta_text(
            observation,
            None,
            known_format_refs,
            omit_default_chat_format,
        ),
    })
}

pub(in crate::orchestrator::orchestrator) fn prompt_cache_turn_entry_delta(
    root_turn_id: &str,
    activation_id: &str,
    anchor_sequence: u64,
    mut forms: Vec<SExpr>,
) -> PromptCacheStructuredDelta {
    forms.insert(
        0,
        delta_pair("operation", delta_atom("set-active-evaluation")),
    );
    let form = delta_list("context-delta", forms);
    PromptCacheStructuredDelta {
        source_sequence: anchor_sequence,
        observation_id: format!("turn-entry:{root_turn_id}:{activation_id}"),
        source_observation_id: None,
        kind: PromptCacheDeltaKind::TurnEntry,
        covered_assistant_call_id: None,
        text: form.to_string(),
    }
}

pub(in crate::orchestrator::orchestrator) fn update_delta_return_binding_text(
    delta_text: &str,
    binding: &crate::session_io::response::ReturnBinding,
) -> Result<String, DynError> {
    let mut tree = crate::sexpr::parse(delta_text)?;
    *tree
        .get_path_mut(&["evaluation-environment", "session-io-return"])
        .ok_or("ContextDelta block has no session-io-return slot")? = binding.expression();
    Ok(tree.to_string())
}
