use crate::event::Event;
use crate::memory::{InterruptedDialogueTurn, MessageDispatchMode};
use serde_json::{json, Value};

pub(crate) fn handle(event: &Event) -> Option<&str> {
    event
        .payload
        .get("interrupt_if_pending")
        .and_then(Value::as_str)
}

// The store resolves the actual predecessor under its existing transaction
// lock. Bind the live stream owner to this admission only, not to a shared DB.
tokio::task_local! {
    static BUS: std::sync::Arc<crate::event::InMemoryEventBus>;
}

pub(crate) async fn with_streams<F: std::future::Future>(
    mode: MessageDispatchMode,
    bus: &std::sync::Arc<crate::event::InMemoryEventBus>,
    claim: F,
) -> F::Output {
    if mode == MessageDispatchMode::Interrupt {
        BUS.scope(bus.clone(), claim).await
    } else {
        claim.await
    }
}

pub(crate) fn has_public_text(session: &str, turn: Option<(&str, u64)>) -> bool {
    BUS.try_with(|bus| bus.has_public_text(session, turn))
        .unwrap_or(false)
}

/// Called after the existing session, Principal and Thread checks, before
/// cancelling any Activation. A verified prefix is evidence for B, not A's
/// final answer. No public reply or interrupted lifecycle is created here.
pub(crate) fn protect_output(
    event: &mut Event,
    old: &InterruptedDialogueTurn,
    generation: i64,
) -> bool {
    if let Some(draft) = event.payload.remove("interrupt_excerpt_candidate") {
        if draft["root_turn_id"] == old.root_turn_id
            && draft["thread_id"] == old.thread_id
            && draft["thread_generation"].as_i64() == Some(generation)
            && draft["session_id"] == event.payload["session_id"]
        {
            event.payload.insert(
                "concurrent_assistant_reply".into(),
                json!({
                    "root_turn_id": old.root_turn_id,
                    "output_id": draft["output_id"],
                    "text": draft["text"],
                }),
            );
        }
    } else {
        // A first delta may have arrived while the request was in transit.
        // Do not attach text the client did not attest to seeing.
        let Some(session) = event.payload.get("session_id").and_then(Value::as_str) else {
            return false;
        };
        if !has_public_text(session, Some((&old.root_turn_id, generation as u64))) {
            return false;
        }
    }
    event
        .payload
        .insert("dispatch_mode".into(), json!("parallel"));
    true
}

pub(crate) fn admit(
    event: &mut Event,
    interrupted: Option<&InterruptedDialogueTurn>,
    mode: MessageDispatchMode,
) -> MessageDispatchMode {
    event.payload.remove("interrupt_excerpt_candidate");
    if interrupted.is_none()
        && (handle(event).is_some()
            || (mode == MessageDispatchMode::Interrupt
                && event.payload.get("dispatch_mode").and_then(Value::as_str) == Some("parallel")))
    {
        event
            .payload
            .insert("dispatch_mode".into(), json!("parallel"));
        // The transaction decides whether the requested interrupt applies.
        // Freeze its decision without rewriting the idempotent caller request.
        if let Some(execution) = event
            .payload
            .get_mut("session_io")
            .and_then(|io| io.pointer_mut("/binding/execution"))
            .and_then(Value::as_object_mut)
        {
            execution.insert("dispatch_mode".into(), json!("parallel"));
        }
        MessageDispatchMode::Parallel
    } else {
        mode
    }
}
