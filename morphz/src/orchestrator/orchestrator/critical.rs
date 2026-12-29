//! A full, authorized maintenance request can read an ordinary seed once.
//! Neither that request nor a paged fallback writes a seed or lineage step.
use super::*;

/// Normal work must stop at the critical line. The maintenance operation
/// itself can use its input reserve. The physical input cap already accounts
/// for any declared output allowance. Also respect the user's smaller cap.
/// Leave the existing forecast margin for estimated (not exact) counts.
pub(super) fn admitted_measurement(
    view: &ContextView,
    baseline: Option<&PromptTokenCount>,
    candidate: Option<PromptTokenCount>,
) -> Option<PromptTokenCount> {
    let measured = comparable_delta_measurement(baseline, candidate?)?;
    let budget = &view.token_budget_policy;
    let limit = view
        .pressure
        .hard_limit
        .min(budget.effective_hard_token_limit)
        .min(budget.physical_prompt_token_limit);
    let margin = if measured.accuracy == PromptTokenAccuracy::Exact {
        0
    } else {
        view.pressure.maintenance_reserve.div_ceil(4)
    };
    (measured.tokens > 0 && measured.tokens < limit.saturating_sub(margin)).then_some(measured)
}

pub(super) struct MaintenanceRequest {
    pub view: ContextView,
    pub messages: Vec<Message>,
    pub measurement: Option<PromptTokenCount>,
    pub limit: usize,
    pub expanded: bool,
}

/// A routing hint only. Do not use it for session admission, access, or the
/// persisted cache contract. The actual maintenance directive stays in the
/// dynamic evaluation alongside the current pressure and permitted actions.
pub(super) fn maintenance_scope(
    policy: &EffectiveModelRequestPolicy,
    thread: &ThreadRecord,
    context: &ContextView,
    overlay: EvaluationContextOverlay<'_>,
    annotations: ResponseAnnotationProtocol,
    system: &Message,
    tools: &[ToolDefinition],
) -> Result<String, DynError> {
    let work = overlay.posture == SessionPosture::Work
        && thread
            .initiating_principal_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        && !thread.agent_id.is_empty();
    let phase = if work { "work" } else { "critical-maintenance" };
    let legacy = prompt_cache_transport_contract_digest_with_custom(
        &policy.model_alias,
        &policy.reasoning_effort,
        phase,
        system,
        tools,
        context.custom.as_ref(),
    );
    let mut inputs =
        SessionDeltaContractInputs::for_view(&legacy, thread, context, overlay, annotations)?;
    if work {
        inputs.runtime_directive = None;
    }
    Ok(delta_provider_scope(
        &inputs,
        &session_delta_contract_digest(&inputs),
    ))
}

/// An emergency Inbox is a page of a fresh authorized projection. Recompute
/// its full weights before slicing. Do not import IDs or sizes from a peer's
/// view, nor count the original tool transcript again as well as its rows.
pub(super) fn attribute_full_view(
    source: &mut ContextView,
    prefix: &str,
    overlay: EvaluationContextOverlay<'_>,
    system: &Message,
    tools: &[ToolDefinition],
) -> Result<(), DynError> {
    let full = compose_segmented_context_message(prefix, &source.sexpr, overlay)?;
    source.attribution = attribute_prompt_components(
        source,
        &[system.clone(), full],
        tools,
        source.pressure.estimated_tokens,
    );
    source.pressure.active_observations = source.observations.len();
    source.pressure.active_frames = source
        .state
        .frames
        .iter()
        .filter(|f| !source.state.retired.contains(&f.id))
        .count();
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) struct MaintenanceLayout<'a> {
    pub scope: &'a str,
    pub mind_prefix: Option<bool>,
}

/// Always start from the current visibility-checked projection. Nothing
/// (including a read result or attachment) is recovered from older requests.
pub(super) fn maintenance_message(
    prefix: &str,
    context: &ContextView,
    overlay: EvaluationContextOverlay<'_>,
    layout: Option<MaintenanceLayout<'_>>,
) -> Result<Message, DynError> {
    let full = compose_segmented_context_message(prefix, &context.sexpr, overlay)?;
    let Some(layout) = layout else {
        return Ok(full);
    };
    let (snapshot, receipts) = delta_context_projection(&full)?;
    split_maintenance_message(
        &snapshot,
        receipts.as_ref(),
        layout.scope,
        layout.mind_prefix,
    )
}

impl Orchestrator {
    /// The pressure decision has already been made against the full view.
    /// Try the least destructive encoding first. If some evidence must be
    /// paged, abridge history before demoting the current input to a reference.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn pack_maintenance_request(
        &self,
        source: &ContextView,
        messages: &[Message],
        tools: &[ToolDefinition],
        model: &str,
        prefix: &str,
        overlay: EvaluationContextOverlay<'_>,
        layout: Option<MaintenanceLayout<'_>>,
        baseline: Option<&PromptTokenCount>,
    ) -> Result<MaintenanceRequest, DynError> {
        let limit = source
            .pressure
            .hard_limit
            .saturating_sub(source.pressure.maintenance_reserve)
            .max(1);
        let n = source.observations.len().max(1);
        let expandable = source
            .observations
            .iter()
            .filter(|o| {
                !o.protected && o.preview.chars().count() > CRITICAL_MAINTENANCE_PREVIEW_CHARS
            })
            .count();
        // Search in priority order. Each pass is monotone in visible material:
        // 1. all candidates, expanding the newest history first
        // 2. complete current input and as many maintenance candidates as fit
        // 3. minimal previews, including the current input, as a last resort.
        // Counts below a required batch size are clamped by the projector.
        let mut minimum = None;
        for pass in 0..3 {
            let mut low = usize::from(pass != 0);
            let largest = if pass == 0 { expandable } else { n };
            let mut high = largest;
            let mut best = None;
            while low <= high {
                let mid = if best.is_none() && high == largest {
                    largest
                } else {
                    low + (high - low) / 2
                };
                let (count, history) = match pass {
                    0 => (n, Some(mid)),
                    1 => (mid, Some(0)),
                    _ => (mid, None),
                };
                let mut view = source.clone();
                self.context_engine.project_maintenance(
                    &mut view,
                    count,
                    CRITICAL_MAINTENANCE_PREVIEW_CHARS,
                    history,
                );
                let mut batch = messages.to_vec();
                batch[1] = maintenance_message(prefix, &view, overlay, layout)?;
                let measurement = self
                    .count_encoding_tokens(&view, &batch, tools, model)
                    .await
                    .map(|m| comparable_delta_measurement(baseline, m.clone()).unwrap_or(m));
                let tokens = measurement.as_ref().map(|m| m.tokens);
                let candidate = MaintenanceRequest {
                    view,
                    messages: batch,
                    measurement,
                    limit: count,
                    expanded: history.is_some(),
                };
                match tokens {
                    Some(t) if t < limit => {
                        best = Some(candidate);
                        low = mid + 1;
                    }
                    None if pass == 2 => return Ok(best.unwrap_or(candidate)),
                    None => break,
                    Some(_) => {
                        if pass == 2 && mid == low {
                            minimum = Some(candidate);
                        }
                        if mid == low {
                            break;
                        }
                        high = mid - 1;
                    }
                }
            }
            if let Some(packed) = best {
                return Ok(packed);
            }
        }
        // The provider remains authoritative when the smallest usable local
        // projection is still estimated over budget.
        let fallback = minimum.ok_or("Missing minimum maintenance projection")?;
        tracing::warn!(
            context_id = %source.context_id,
            session_id = %source.active_session_id,
            estimated_tokens = fallback.measurement.as_ref().map(|m| m.tokens),
            advisory_input_budget = limit,
            event_code = "orchestrator.context_pressure.minimum_projection_over_budget",
            "Submitting the smallest maintenance view for provider-side admission"
        );
        Ok(fallback)
    }
}
