use crate::event::Event;
use crate::memory::{InterruptedDialogueTurn, MessageDispatchMode};
use serde_json::{json, Value};

pub(crate) fn handle(event: &Event) -> Option<&str> {
    event
        .payload
        .get("interrupt_if_pending")
        .and_then(Value::as_str)
}

pub(crate) fn excerpt<'a>(
    event: &'a Event,
    old: &InterruptedDialogueTurn,
    generation: i64,
) -> Option<&'a Value> {
    let draft = event.payload.get("interrupt_excerpt_candidate")?;
    (draft["root_turn_id"] == old.root_turn_id
        && draft["thread_id"] == old.thread_id
        && draft["thread_generation"].as_i64() == Some(generation))
    .then_some(draft)
}

pub(crate) fn public_event(event: &Event, draft: &Value) -> Event {
    Event::new(
        format!("interrupted_reply_{}", event.id),
        "Runtime".into(),
        "runtime_control".into(),
        "runtime/dialogue_interrupted".into(),
        json!({
            "context_id": event.payload.get("context_id"),
            "session_id": draft["session_id"],
            "root_turn_id": draft["root_turn_id"],
            "thread_id": draft["thread_id"],
            "thread_generation": draft["thread_generation"],
            "activation_id": draft["activation_id"],
            "model_attempt_id": draft["model_attempt_id"],
            "attempt_id": draft["model_attempt_id"],
            "publication_key": draft["publication_key"],
            "output_id": draft["output_id"],
            "first_visible_at": draft["timestamp"],
            "text": draft["text"],
            "complete": false,
            "disposition": "interrupted",
            "interrupted_by": event.id,
        })
        .as_object()
        .unwrap()
        .clone(),
    )
}

pub(crate) fn admit(
    event: &mut Event,
    interrupted: Option<&InterruptedDialogueTurn>,
    mode: MessageDispatchMode,
) -> MessageDispatchMode {
    let candidate = event.payload.remove("interrupt_excerpt_candidate");
    if let (Some(old), Some(draft)) = (interrupted, candidate) {
        if let Some(id) = &old.reply_event_id {
            event.payload.insert(
                "interrupted_assistant_reply".into(),
                json!({
                    "id": id,
                    "root_turn_id": old.root_turn_id,
                    "text": draft["text"],
                }),
            );
        }
    }
    if handle(event).is_some() && interrupted.is_none_or(|old| old.reply_event_id.is_some()) {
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
