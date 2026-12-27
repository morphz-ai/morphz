//! Reserve space for tool results on the request which selected them.
//! A persisted observation must never change length just because a later
//! request has a different waterline.
use super::{ContextPressure, Event, TYPE_TOOL_OUTPUT};
use crate::config::DEFAULT_OBSERVATION_PREVIEW_CHARS;

/// Use the provider's full input (including cache reads) or the physical
/// prompt estimate. Leave the maintenance reserve intact and allow for two
/// growth steps as in the warning forecast. Charge one character per token,
/// the conservative side of the Context text estimator. The next physical
/// request still passes normal token admission.
pub(crate) fn batch_chars(
    pressure: &ContextPressure,
    measured: Option<usize>,
    (input, output): (Option<u64>, Option<u64>),
) -> usize {
    let used = input
        .filter(|&n| n > 0)
        .map(|n| usize::try_from(n).unwrap_or(usize::MAX))
        .or(measured.filter(|&n| n > 0))
        .unwrap_or(pressure.estimated_tokens);
    let generated = usize::try_from(output.unwrap_or_default()).unwrap_or(usize::MAX);
    pressure
        .hard_limit
        .saturating_sub(pressure.maintenance_reserve)
        .saturating_sub(used)
        .saturating_sub(generated)
        / 2
}

pub(crate) fn per_call(total: usize, calls: usize, configured: usize) -> usize {
    let share = total / calls.max(1);
    if configured == DEFAULT_OBSERVATION_PREVIEW_CHARS {
        share
    } else {
        share.min(configured)
    }
}

/// A preference from the selecting call can only narrow its own result.
/// Keep it outside the command output, including on remote executions.
pub(crate) fn exec_tokens(arguments: &str) -> Option<usize> {
    let args: serde_json::Value = serde_json::from_str(arguments).ok()?;
    usize::try_from(args.get("max_output_tokens")?.as_u64()?)
        .ok()
        .filter(|&n| n > 0)
}

pub(super) fn preview(event: &Event, text: &str, fallback: usize) -> (String, bool) {
    preview_at(event, text, preview_limit(event, fallback))
}

/// A historical proof gives an exact character count, even if that count
/// happens to equal the configuration's automatic-budget sentinel.
pub(super) fn preview_at(event: &Event, text: &str, chars: usize) -> (String, bool) {
    if let Some(short) = super::exec_receipt::requested_preview(event, text) {
        return (super::preview_text(&short, chars).0, true);
    }
    super::preview_text(text, chars)
}

/// Only the executor can grant the extra space. Old receipts and other
/// tools retain their original projection. Do not inspect a tool's JSON
/// body for this metadata.
pub(crate) fn preview_limit(event: &Event, fallback: usize) -> usize {
    if event.event_type == TYPE_TOOL_OUTPUT
        && event.actor == "System-Executor"
        && matches!(
            event.payload.get("tool_name").and_then(|v| v.as_str()),
            Some("read" | "exec")
        )
    {
        if let Some(limit) = event
            .payload
            .get("result_preview_chars")
            .and_then(|v| v.as_u64())
            .and_then(|n| usize::try_from(n).ok())
        {
            return per_call(limit, 1, fallback);
        }
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn input_includes_cache_hits_and_result_shares_keep_the_reserve() {
        let mut pressure: ContextPressure = serde_json::from_value(json!({
            "level":"normal", "estimated_tokens":180_000, "soft_limit":209_716,
            "hard_limit":262_144, "maintenance_reserve":32_768,
            "active_frames":0,"active_observations":0
        }))
        .unwrap();
        let measured = Some(200_000);
        let total = batch_chars(&pressure, measured, (Some(210_000), Some(1_000)));
        assert_eq!(total, (262_144 - 32_768 - 210_000 - 1_000) / 2);
        assert_eq!(
            per_call(total, 3, DEFAULT_OBSERVATION_PREVIEW_CHARS),
            total / 3
        );
        assert_eq!(per_call(total, 3, 128), 128);
        assert_eq!(
            batch_chars(&pressure, measured, (Some(0), None)),
            (229_376 - 200_000) / 2
        );
        assert_eq!(
            batch_chars(&pressure, None, (None, None)),
            (229_376 - 180_000) / 2
        );
        assert_eq!(batch_chars(&pressure, measured, (Some(229_376), None)), 0);
        assert_eq!(
            batch_chars(&pressure, measured, (Some(u64::MAX), Some(u64::MAX))),
            0
        );
        pressure.hard_limit *= 4;
        assert!(batch_chars(&pressure, measured, (None, None)) > 300_000);
    }

    #[test]
    fn old_events_and_untrusted_text_cannot_expand_their_disclosure() {
        let mut event = Event::new(
            "result".into(),
            "System-Executor".into(),
            TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            serde_json::from_value(
                json!({"tool_name":"read","text":r#"{"result_preview_chars":200000}"#}),
            )
            .unwrap(),
        );
        let fallback = DEFAULT_OBSERVATION_PREVIEW_CHARS;
        assert_eq!(preview_limit(&event, fallback), fallback);
        event
            .payload
            .insert("result_preview_chars".into(), json!(30000));
        assert_eq!(preview_limit(&event, fallback), 30_000);
        assert_eq!(preview_limit(&event, 512), 512);
        event.payload.insert("tool_name".into(), json!("search"));
        assert_eq!(preview_limit(&event, fallback), fallback);
        event.payload.insert("tool_name".into(), json!("exec"));
        assert_eq!(preview_limit(&event, fallback), 30_000);
        event.actor = "User".into();
        assert_eq!(preview_limit(&event, fallback), fallback);
    }
}
