//! Only for the model-facing copy of an already recorded tool call. Never
//! normalize an incoming call, its durable evidence or a signed provider Part.
use serde_json::Value;
use std::borrow::Cow;

/// Remove JSON layout, preserving the exact lexemes (including escapes,
/// numbers, order and all whitespace inside strings). A parse + serialize
/// round trip would change values on some providers. Fail closed on any
/// syntax, duplicate-key or budget error, even if stripping could fix it.
pub(crate) fn model_tool_arguments(raw: &str) -> Cow<'_, str> {
    let mut out = String::new();
    let mut start = 0;
    let mut quoted = false;
    let mut escaped = false;
    for (i, b) in raw.bytes().enumerate() {
        match b {
            _ if escaped => escaped = false,
            b'\\' if quoted => escaped = true,
            b'"' => quoted = !quoted,
            b' ' | b'\t' | b'\n' | b'\r' if !quoted => {
                if start != i {
                    out.push_str(&raw[start..i]);
                }
                start = i + 1;
            }
            _ => (),
        }
    }
    if start == 0 || crate::session_io::native::parse_tool_arguments(raw).is_err() {
        return Cow::Borrowed(raw);
    }
    out.push_str(&raw[start..]);
    Cow::Owned(out)
}

pub(crate) fn project_function_arguments(function: &mut Value) {
    if let Some(Value::String(raw)) = function.get_mut("arguments") {
        if let Cow::Owned(projected) = model_tool_arguments(raw) {
            *raw = projected;
        }
    }
}

/// Shared by the Chat adapter and the structured Observation fallback.
pub(crate) fn project_tool_calls(calls: &mut Value) {
    if let Some(calls) = calls.as_array_mut() {
        for call in calls {
            if call["type"] == "function" {
                if let Some(function) = call.get_mut("function") {
                    project_function_arguments(function);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_layout_is_removed_even_for_a_padded_edit() {
        let padded = format!(
            "{{\r\n\"z \\\" 中\\\\\"{}:\t[ \"  x  \", \"\\u0020\" ], \"a\": 42 }}",
            " ".repeat(713456)
        );
        let compact = model_tool_arguments(&padded);
        assert_eq!(compact, r#"{"z \" 中\\":["  x  ","\u0020"],"a":42}"#);
        assert!(matches!(model_tool_arguments(&compact), Cow::Borrowed(_)));
        assert_eq!(model_tool_arguments(r#"{"n": -0}"#).as_ref(), r#"{"n":-0}"#);
    }

    #[test]
    fn invalid_or_untrusted_argument_strings_never_become_executable() {
        for args in [
            r#"{"x": 1 0}"#,
            r#"{"x": 1,"x":2}"#,
            "[ 1 ]",
            "{",
            "{\u{00a0} }",
        ] {
            assert!(
                matches!(model_tool_arguments(args), Cow::Borrowed(_)),
                "{args}"
            );
        }
    }
}
