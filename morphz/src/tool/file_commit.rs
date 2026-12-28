//! Bind a committed local mutation to its actual execution, not to a nearby
//! row or the contents of a preview. No command, argument or copy of the
//! resulting file is carried by this link.
use super::filesystem::{EditFileArgs, WriteFileArgs};
use super::{diff_line_count, sha256_hex, CURRENT_ATTEMPT_ID, CURRENT_EXECUTION_JOB};
use serde::{Deserialize, Serialize};
use std::fmt::Write;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Link {
    pub job: String,
    pub attempt: String,
    pub call: String,
    pub event: String,
    pub path: String,
    pub bytes: usize,
    pub before: Option<String>,
    pub after: String,
    pub body: Body,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub(crate) enum Body {
    Create,
    Overwrite,
    Edit {
        replacements: usize,
        // Changes are ordered by file position, not request order. Only
        // one-to-one edits can supply the body via the original arguments.
        positions: Vec<(usize, usize, usize)>,
        edits_sha256: Option<String>,
    },
}

impl Link {
    pub(super) fn current(
        context: &str,
        session: &str,
        event: &str,
        change: &super::FileChangeRecord<'_>,
        body: Body,
    ) -> Option<Self> {
        let attempt = CURRENT_ATTEMPT_ID.try_with(Clone::clone).ok()?;
        CURRENT_EXECUTION_JOB
            .try_with(|job| {
                let job = job.as_ref()?;
                (job.context_id == context
                    && job.session_id == session
                    && !job.parent_job_id.is_empty()
                    && !job.tool_call_id.is_empty()
                    && !attempt.is_empty())
                .then(|| Self {
                    job: job.parent_job_id.clone(),
                    call: job.tool_call_id.clone(),
                    event: event.into(),
                    path: change.path.into(),
                    bytes: change.bytes_after,
                    before: change.before_sha256.map(str::to_owned),
                    after: change.after_sha256.into(),
                    attempt,
                    body,
                })
            })
            .ok()?
    }
}

fn edit_digest(args: &EditFileArgs) -> Option<String> {
    Some(sha256_hex(&serde_json::to_vec(&args.edits).ok()?))
}

impl Body {
    pub(super) fn write(args: &WriteFileArgs) -> Option<Self> {
        match args.mode.as_str() {
            "create" => Some(Self::Create),
            "overwrite" => Some(Self::Overwrite),
            _ => None,
        }
    }

    pub(super) fn edit(
        args: &EditFileArgs,
        replacements: usize,
        positions: impl FnOnce() -> Vec<(usize, usize, usize)>,
    ) -> Option<Self> {
        let exact = args.edits.len() == replacements && !args.edits.iter().any(|e| e.replace_all);
        Some(Self::Edit {
            replacements,
            positions: if exact { positions() } else { Vec::new() },
            edits_sha256: if exact { edit_digest(args) } else { None },
        })
    }

    pub(crate) fn identity(&self) -> (&'static str, &'static str) {
        match self {
            Self::Create => ("write", "create"),
            Self::Overwrite => ("write", "overwrite"),
            Self::Edit { .. } => ("edit", "edit"),
        }
    }
}

/// A typed coverage check, not a copy of the requested file. This allows
/// both Seed and Delta to use the same proof without reading rendered text.
#[derive(Clone, Debug)]
pub(crate) enum Arguments {
    Create {
        path: String,
        after: String,
        lines: usize,
    },
    Edit {
        path: String,
        before: String,
        digest: String,
        lines: Vec<(usize, usize)>,
    },
}

impl Arguments {
    pub(crate) fn from_call(name: &str, arguments: &str) -> Option<Self> {
        if !matches!(name, "write" | "edit") {
            return None;
        }
        let args = crate::session_io::native::parse_tool_arguments(arguments).ok()?;
        let raw = crate::session_io::Data::Object(args).json();
        if name == "write" {
            let args: WriteFileArgs = serde_json::from_str(&raw).ok()?;
            return (args.mode == "create").then(|| Self::Create {
                path: args.path,
                after: sha256_hex(args.content.as_bytes()),
                lines: diff_line_count(&args.content),
            });
        }
        let args: EditFileArgs = serde_json::from_str(&raw).ok()?;
        if args.edits.is_empty() || args.edits.iter().any(|e| e.replace_all) {
            return None;
        }
        Some(Self::Edit {
            digest: edit_digest(&args)?,
            path: args.path,
            before: args.expected_sha256,
            lines: args
                .edits
                .iter()
                .map(|e| (diff_line_count(&e.old_text), diff_line_count(&e.new_text)))
                .collect(),
        })
    }

    /// Overwrite contains prior bytes absent from its call. Keep that evidence.
    pub(crate) fn coordinates(&self, link: &Link) -> Option<String> {
        match (self, &link.body) {
            (Self::Create { path, after, lines }, Body::Create)
                if *path == link.path && link.before.is_none() && *after == link.after =>
            {
                Some(format!("content @@ -1,0 +1,{lines} @@"))
            }
            (
                Self::Edit {
                    path,
                    before,
                    digest,
                    lines,
                },
                Body::Edit {
                    positions,
                    edits_sha256: Some(bound),
                    replacements,
                },
            ) if *path == link.path
                && link.before.as_ref() == Some(before)
                && digest == bound
                && lines.len() == *replacements
                && positions.len() == *replacements =>
            {
                let mut seen = vec![false; positions.len()];
                let mut summary = String::new();
                for &(index, old, new) in positions {
                    let (removed, added) = lines.get(index)?;
                    if std::mem::replace(&mut seen[index], true) || old == 0 || new == 0 {
                        return None;
                    }
                    writeln!(
                        summary,
                        "edits[{index}] @@ -{old},{removed} +{new},{added} @@"
                    )
                    .ok()?;
                }
                summary.pop();
                Some(summary)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    impl Body {
        fn coordinates(
            &self,
            raw: &str,
            path: &str,
            before: Option<&str>,
            after: &str,
        ) -> Option<String> {
            Arguments::from_call(self.identity().0, raw)?.coordinates(&Link {
                job: "job".into(),
                attempt: "a".into(),
                call: "c".into(),
                event: "event".into(),
                path: path.into(),
                bytes: 0,
                before: before.map(str::to_owned),
                after: after.into(),
                body: self.clone(),
            })
        }
    }

    #[test]
    fn untrusted_transport_cannot_claim_a_local_commit() {
        use crate::tool::ToolExecutionResult;
        let value = serde_json::json!({
            "text":"ordinary result", "model_attachments":[],
            "file_commit":{"job":"job","attempt":"a","call":"c","event":"e","path":"f",
                "bytes":1,"before":null,"after":"x","body":{"operation":"create"}}
        });
        let result: ToolExecutionResult = serde_json::from_value(value.clone()).unwrap();
        assert!(result.file_commit.is_none());
        let transport = serde_json::json!({"_morphz_tool_result":value});
        assert!(ToolExecutionResult::decode_transport(transport.to_string())
            .file_commit
            .is_none());
    }

    #[test]
    fn edit_mapping_is_exact_including_order_and_trailing_newlines() {
        let raw = json!({"path":"f","expected_sha256":"before","edits":[
            {"old_text":"bottom","new_text":"last\n"},
            {"old_text":"top\n","new_text":"一\n二\n"}
        ]})
        .to_string();
        let args: EditFileArgs = serde_json::from_str(&raw).unwrap();
        let body = Body::edit(&args, 2, || vec![(1, 1, 1), (0, 5, 6)]).unwrap();
        let resolve = |raw: &str| body.coordinates(raw, "f", Some("before"), "after");
        assert_eq!(
            resolve(&raw).unwrap(),
            "edits[1] @@ -1,1 +1,2 @@\nedits[0] @@ -5,1 +6,1 @@"
        );
        assert!(resolve(&raw.replace("last\\n", "last")).is_none());
        assert!(resolve(&raw.replace("before", "other")).is_none());
        assert!(resolve(&raw.replace("bottom", "other")).is_none());
        assert!(Body::edit(&args, 2, || vec![(0, 1, 1), (0, 2, 2)])
            .unwrap()
            .coordinates(&raw, "f", Some("before"), "after")
            .is_none());
    }

    #[test]
    fn preserve_diff_when_call_does_not_fully_describe_the_change() {
        let raw = json!({"path":"f","expected_sha256":"before",
            "edits":[{"old_text":"s","new_text":"x","replace_all":true}]})
        .to_string();
        let args = serde_json::from_str(&raw).unwrap();
        let body = Body::edit(&args, 100_000, || {
            panic!("must not store an unbounded match index")
        })
        .unwrap();
        assert!(body
            .coordinates(&raw, "f", Some("before"), "after")
            .is_none());
        assert!(Body::Overwrite
            .coordinates(
                r#"{"path":"f","content":"x","mode":"overwrite"}"#,
                "f",
                Some("before"),
                "after"
            )
            .is_none());
    }
}
