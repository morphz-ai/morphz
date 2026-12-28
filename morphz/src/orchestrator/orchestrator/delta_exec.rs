//! Project complete, successful foreground receipts inside a split Delta.
//! Never truncate stdout, infer permissions or change the durable receipt.
use super::{atom, delta_atom, delta_list, delta_pair, fields, SExpr};

pub(super) struct Success {
    scope: (String, String),
    boundary: SExpr,
    artifact: String,
    output: String,
}

#[derive(Default)]
pub(super) struct Executions {
    // Just the last literal, scoped to this physical append stream.
    last: Option<((String, String), SExpr, String)>,
}

impl Success {
    pub(super) fn read(tree: &SExpr) -> Option<Self> {
        let row = tree.get_path(&["inbox-append", "observation"])?;
        if atom(row, "tool")? != "exec"
            || atom(row, "tool-status")? != "success"
            || atom(row, "actor")? != "System-Executor"
            || atom(row, "topic")? != "chat/tool_output"
            || atom(row, "kind")? != "tool_output"
        {
            return None;
        }
        let content = row.get_path(&["content"])?;
        fields(content, ["representation", "total-chars", "text"])?;
        let raw = atom(content, "text")?;
        if atom(content, "representation")? != "full"
            || raw.len() > crate::tool::resource_read::PAGE_BUDGET * 2
        {
            return None;
        }
        let r: serde_json::Value = serde_json::from_str(raw).ok()?;
        let boundary = r.get("effective_boundary")?.as_object()?;
        let status = boundary.get("sandbox_status")?.as_str()?;
        let output = r.get("output")?.as_str()?;
        let artifact = r.get("artifact_path")?.as_str()?;
        let empty = output.is_empty();
        if r.get("kind")? != "exec_result"
            || r.get("execution")? != "completed"
            || r.get("process_status")? != "succeeded"
            || r.get("exit_code")?.as_i64()? != 0
            || artifact.is_empty()
            || !matches!(status, "enforced" | "disabled")
            // The outer flag describes the serialized receipt. A successful
            // command may have no stdout and still have a nonempty receipt.
            || atom(row, "output-empty")? != "false"
            || output.starts_with("[Context preview was truncated")
            // Preserve JSON escaping for binary/control data in command logs.
            || output.chars().any(|c| c.is_control() && !matches!(c, '\r' | '\t' | '\n'))
            || serde_json::to_string(&r).ok()? != raw
        {
            return None;
        }
        // Raw Runtime JSON, or the exact earlier completed_exec projection
        // which omits three provably empty/default fields on enforced success.
        let chars = atom(content, "total-chars")?.parse::<usize>().ok()?;
        match (r.as_object()?.len(), boundary.len()) {
            (9, 5)
                if r.get("boundary_remediation")?.is_null()
                    && r.get("output_empty")?.as_bool()? == empty
                    && boundary.get("secret_env")?.as_array()?.is_empty()
                    && chars == raw.chars().count() => {}
            (7, 4) if status == "enforced" && !empty => {
                let mut original = r.clone();
                original["boundary_remediation"] = serde_json::Value::Null;
                original["output_empty"] = serde_json::Value::Bool(empty);
                original["effective_boundary"]["secret_env"] = serde_json::json!([]);
                if original.to_string().chars().count() != chars {
                    return None;
                }
            }
            _ => return None,
        }
        Some(Self {
            scope: (atom(row, "session")?.into(), atom(row, "principal")?.into()),
            boundary: delta_list(
                "effective_boundary",
                vec![
                    delta_pair("sandbox_status", delta_atom(status)),
                    delta_pair(
                        "sandbox_backend",
                        delta_atom(boundary.get("sandbox_backend")?.as_str()?),
                    ),
                    delta_pair(
                        "network_enabled",
                        delta_atom(boundary.get("network_enabled")?.as_bool()?),
                    ),
                    delta_pair(
                        "permission_request_available",
                        delta_atom(boundary.get("permission_request_available")?.as_bool()?),
                    ),
                ],
            ),
            artifact: artifact.into(),
            output: output.into(),
        })
    }
}

impl Executions {
    // Called only after the source, result and observation identity passed the
    // same admission checks as other receipts. A skipped row cannot own a ref.
    pub(super) fn project(
        &mut self,
        tree: &mut SExpr,
        success: Success,
        inline: bool,
    ) -> Option<()> {
        let row = tree.get_path_mut(&["inbox-append", "observation"])?;
        let reference = atom(row, "ref")?.to_owned();
        let field = if inline { "tool-output" } else { "content" };
        let target = row.get_path_mut(&[field, "text"])?;
        let boundary = match &self.last {
            Some((scope, b, owner))
                if *scope == success.scope && *b == success.boundary && &reference != owner =>
            {
                delta_pair(
                    "effective_boundary",
                    delta_pair("same-as", delta_atom(owner)),
                )
            }
            _ => {
                self.last = Some((success.scope, success.boundary.clone(), reference));
                success.boundary
            }
        };
        *target = delta_list(
            "exec-completed",
            vec![
                delta_pair("exit_code", delta_atom(0)),
                boundary,
                delta_pair("artifact_path", delta_atom(success.artifact)),
                delta_pair("output", delta_atom(success.output)),
            ],
        );
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn success(log: &str) -> Value {
        json!({
            "kind": "exec_result", "execution":"completed", "exit_code":0,
            "process_status":"succeeded", "output":log, "output_empty":log.is_empty(),
            "artifact_path":"/log with space", "boundary_remediation":null,
            "effective_boundary":{
                "network_enabled":true, "permission_request_available":false,
                "sandbox_backend":"test", "sandbox_status":"disabled", "secret_env":[]
            }
        })
    }

    fn tree(r: &Value, i: usize, principal: &str) -> SExpr {
        let text = r.to_string();
        crate::sexpr::parse(&format!(
            r#"(context-delta (operation append-inbox-observation)
            (inbox-append (observation (ref @e{i}) (session s) (principal {principal})
            (tool exec) (kind tool_output) (topic chat/tool_output) (actor System-Executor)
            (content (representation full) (total-chars {}) (text {}))
            (tool-status success) (output-empty false))))"#,
            text.chars().count(),
            delta_atom(&text)
        ))
        .unwrap()
    }

    #[test]
    fn repeat_only_aliases_an_earlier_literal_in_the_same_scope_and_live_stream() {
        let mut index = Executions::default();
        let mut r = success("中文 (ref @e9)\n\"a\"\\b\n");
        for (i, principal, owner) in [
            (1, "p", None),
            (2, "p", Some("@e1")),
            (3, "q", None),
            (4, "q", None),
            (5, "q", Some("@e4")),
            (6, "q", None),
        ] {
            if i == 4 {
                r["effective_boundary"]["network_enabled"] = json!(false);
            }
            if i == 6 {
                index = Executions::default();
            }
            let mut t = tree(&r, i, principal);
            let proof = Success::read(&t).unwrap();
            index.project(&mut t, proof, false).unwrap();
            let roundtrip = crate::sexpr::parse(&t.to_string()).unwrap();
            let data = roundtrip
                .get_path(&["inbox-append", "observation", "content", "exec-completed"])
                .unwrap();
            assert_eq!(atom(data, "artifact_path"), Some("/log with space"));
            assert_eq!(atom(data, "output"), r["output"].as_str());
            if let Some(owner) = owner {
                assert_eq!(
                    data.get_path(&["effective_boundary", "same-as"]),
                    Some(&delta_atom(owner))
                );
            } else {
                assert_eq!(
                    data.get_path(&["effective_boundary", "network_enabled"]),
                    Some(&delta_atom(i < 4))
                );
            }
        }
    }

    #[test]
    fn only_complete_foreground_success_can_omit_fields() {
        let mut r = success("");
        assert!(Success::read(&tree(&r, 1, "p")).is_some());
        for (field, value) in [
            ("/execution", json!("running")),
            ("/exit_code", json!(1)),
            ("/process_status", json!("failed")),
            ("/artifact_path", json!("")),
            ("/boundary_remediation", json!("retry")),
            ("/effective_boundary/secret_env", json!(["HIDDEN"])),
            ("/effective_boundary/sandbox_status", json!("unknown")),
            ("/output_empty", json!(false)),
        ] {
            let mut bad = r.clone();
            *bad.pointer_mut(field).unwrap() = value;
            assert!(Success::read(&tree(&bad, 1, "p")).is_none(), "{field}");
        }
        r = success("enforced");
        r["effective_boundary"]["sandbox_status"] = json!("enforced");
        let mut t = tree(&r, 1, "p");
        r.as_object_mut().unwrap().remove("boundary_remediation");
        r.as_object_mut().unwrap().remove("output_empty");
        r["effective_boundary"]
            .as_object_mut()
            .unwrap()
            .remove("secret_env");
        *t.get_path_mut(&["inbox-append", "observation", "content", "text"])
            .unwrap() = delta_pair("text", delta_atom(&r));
        assert!(Success::read(&t).is_some());
        assert!(Success::read(&tree(&r, 1, "p")).is_none());
        let mut r = success("ok");
        for (from, to) in [
            ("representation full", "representation preview"),
            ("total-chars ", "total-chars 99"),
            ("System-Executor", "Human"),
            ("tool exec", "tool eval"),
            ("output-empty false", "output-empty true"),
        ] {
            let literal = tree(&r, 1, "p").to_string().replace(from, to);
            assert!(Success::read(&crate::sexpr::parse(&literal).unwrap()).is_none());
        }
        r["future_field"] = json!("preserve");
        assert!(Success::read(&tree(&r, 1, "p")).is_none());
    }
}
