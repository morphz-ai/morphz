//! A context_tx can carry a conditional return. The original assistant call
//! remains a work event; only the successor owning its committed receipt may
//! settle the turn. Recovery follows the same durable signal and outcome CAS.
use super::*;
use crate::session_io::native::{self, TxCompletion};

pub(super) struct PendingReturn {
    pub(super) model_attempt_id: String,
    completion: TxCompletion,
}

pub(super) fn validate_batch(bundle: Option<&PersistedAnnotations>) -> Result<(), String> {
    if let Some(bundle) = bundle {
        if let Some(native) = &bundle.native_response {
            native::tx_completion(&bundle.raw_response, &native.binding)
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

pub(super) fn pending_return(
    activation: &ThreadActivationRecord,
    thread: &ThreadRecord,
    source: &Event,
    receipt: &Event,
    bundle: &PersistedAnnotations,
) -> Option<PendingReturn> {
    let evidence = bundle.native_response.as_ref()?;
    if !evidence.binding.context_tx_completion
        || bundle.return_binding.as_ref() != Some(&evidence.binding.caller)
        || !evidence.binding.caller.is_native()
        || activation.trigger_kind != "chat/tool_output"
        || receipt.id != activation.trigger_event_id
        || receipt.topic != activation.trigger_kind
        || receipt.event_type != crate::event::TYPE_TOOL_OUTPUT
        || source.topic != "chat/assistant_call"
        || source.event_type != crate::event::TYPE_AGENT_CALL
        || source.sequence? >= receipt.sequence?
        || receipt.payload.get("assistant_call_event_id")?.as_str()? != source.id
        || receipt.payload.get("tool_status")?.as_str()? != "success"
        || !context_tx_output_succeeded(receipt)
    {
        return None;
    }
    let parent = activation.parent_activation_id.as_deref()?;
    let model_attempt_id = source.payload.get("model_attempt_id")?.as_str()?;
    for event in [source, receipt] {
        let data = &event.payload;
        if data.get("activation_id")?.as_str()? != parent
            || data.get("model_attempt_id")?.as_str()? != model_attempt_id
            || data.get("thread_generation")?.as_u64()? != activation.generation
            || data.get("thread_id")?.as_str()? != thread.id
            || data.get("root_turn_id")?.as_str()? != activation.root_turn_id
            || data.get("session_id")?.as_str()? != activation.session_id
            || data.get("context_id")?.as_str()? != activation.context_id
            || data.get("principal_id").and_then(serde_json::Value::as_str)
                != activation.initiating_principal_id.as_deref()
        {
            return None;
        }
    }
    let completion = native::tx_completion(&bundle.raw_response, &evidence.binding).ok()??;
    // Replay the frozen native decoder even with display annotations off.
    // Correlate both call ID and the exact transaction actually dispatched.
    let decoded = native::decode_messages(
        &bundle.raw_response,
        &evidence.messages,
        &evidence.binding,
        model_attempt_id,
    )
    .ok()?;
    let [call] = decoded.response.tool_calls.as_slice() else {
        return None;
    };
    let [executed] = source.payload.get("tool_calls")?.as_array()?.as_slice() else {
        return None;
    };
    if receipt.payload.get("tool_call_id")?.as_str()? != call.id
        || executed["id"] != call.id
        || executed["function"]["name"] != "context_tx"
        || executed["function"]["arguments"] != call.arguments
    {
        return None;
    }
    Some(PendingReturn {
        model_attempt_id: model_attempt_id.into(),
        completion,
    })
}

impl Orchestrator {
    pub(super) async fn finish_committed_tx(
        &self,
        activation: &ThreadActivationRecord,
        thread: &ThreadRecord,
        context: &ContextView,
        store: &dyn SessionStore,
        pending: &PendingReturn,
    ) -> Result<bool, DynError> {
        // The causality snapshot already owns the exact batch claimed for
        // this activation. Pending signals are checked separately below.
        let Some(focus) = context.activation.as_ref() else {
            return Ok(false);
        };
        let [signal] = focus.signal_batch.as_slice() else {
            return Ok(false);
        };
        // If another input arrived, the original answer may already be
        // obsolete. Check the mailbox after the jobs that can signal it.
        if focus.activation_id != activation.id
            || focus.thread_id.as_deref() != Some(&thread.id)
            || signal.event_id != activation.trigger_event_id
            || signal.kind != activation.trigger_kind
            || signal.sequence != activation.trigger_sequence
            || self
                .owed_background_jobs_for_thread(
                    &activation.session_id,
                    &activation.context_id,
                    thread,
                )
                .await?
                > 0
            || !store
                .list_schedules(Some(&thread.id), Some(ScheduleStatus::Queued))
                .await?
                .is_empty()
            || has_pending_owned_thread_group(store, activation).await?
            || (thread.kind == ThreadKind::Execution
                && store.has_pending_attached_delegation(activation).await?)
            || store
                .next_pending_thread_signal(&thread.id)
                .await?
                .is_some()
        {
            return Ok(false);
        }
        let mut attributes = vec![(
            "context_tx_receipt_id".into(),
            json!(activation.trigger_event_id),
        )];
        let parent = context.parent_session_id.as_deref();
        match &pending.completion {
            TxCompletion::Reply(text) => {
                self.publish_evaluation_result(
                    &activation.session_id,
                    activation,
                    thread,
                    Some(&pending.model_attempt_id),
                    text.clone(),
                    parent,
                    attributes,
                )
                .await?;
            }
            TxCompletion::Silent => {
                attributes.push(("model_attempt_id".into(), json!(pending.model_attempt_id)));
                self.publish_no_reply_with_attributes(
                    &activation.session_id,
                    &activation.id,
                    parent,
                    attributes,
                )
                .await?;
            }
        }
        Ok(true)
    }
}
