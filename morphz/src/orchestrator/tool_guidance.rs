//! Stable application-specific parts of the model contract. Only Runtime-authored
//! fields are projected. Never rewrite a user message, Custom, Mind, or history.
use crate::llm::ToolDefinition;
use crate::sexpr::SExpr;
use std::collections::BTreeSet;
use std::sync::OnceLock;

/// The standard Work surface must remain usable on the proven route.
/// Attachment-only cloud hosts need the full list of workspace candidates.
pub(super) fn supports_workspace(capabilities: &[String]) -> bool {
    ["read", "write", "search", "edit", "exec", "list_skills"]
        .iter()
        .all(|name| capabilities.iter().any(|cap| cap == name))
}

pub(crate) struct ToolGuidance {
    names: BTreeSet<String>,
    work: OnceLock<String>,
}

impl ToolGuidance {
    pub(crate) fn new(names: BTreeSet<String>) -> Self {
        Self {
            names,
            work: OnceLock::new(),
        }
    }

    pub(crate) fn has(&self, name: &str) -> bool {
        self.names.contains(name)
    }

    /// Mini has no device directory or scheduling tools. Explicit workspace
    /// reads are handled separately. Preserve the catalog for all extensions
    /// except delegation (inherits its caller's node) and interactive input.
    pub(crate) fn can_omit_mobile_directory(&self, capabilities: &[String]) -> bool {
        self.names.iter().all(|name| match name.as_str() {
            // A cloud host that only serves attachments is not a substitute
            // for an actual workspace. Preserve other available candidates.
            "read" | "write" | "search" | "edit" | "exec" | "list_skills" => {
                capabilities.contains(name)
            }
            "context_tx" | "recall" | "delegate" | crate::user_input::TOOL_NAME => true,
            _ => false,
        })
    }

    pub(crate) fn work_prompt(&self, template: &str) -> &str {
        self.work.get_or_init(|| {
            let mut root = crate::sexpr::parse(template).expect("validated semantic Work prompt");
            let core = "layer-0-core";
            let work = "layer-1-work";
            if !self.has("eval") {
                field(&mut root, &["model-role", "language"], None);
            }
            if !self.has("principal") {
                field(&mut root, &[core, "identity-and-sessions", "principal"],
                      Some("kernel.active-principal and observation.principal are authoritative identity facts. Never guess identity."));
            }
            if !self.has("send_message") || !self.has("session_signal") {
                field(&mut root, &[core, "identity-and-sessions", "routing"],
                      Some("reply to kernel.active-session or return the exact typed infer value to parent Plan"));
            }
            if !self.has("request_user_input") {
                field(&mut root, &[core, "decision-modes", "ask-user"], None);
            }
            if !self.has("read") || !self.has("search") {
                field(&mut root, &[work, "workspace-tools", "discovery"], None);
            }
            if !self.has("read") {
                field(&mut root, &[work, "workspace-tools", "read"], None);
            } else if !self.has("transfer") {
                field(&mut root, &[work, "workspace-tools", "read"],
                      Some("read only needed authorized files, public URLs, Session attachments or registered resources"));
            }
            if ["read", "write", "edit", "exec"].iter().any(|name| !self.has(name)) {
                field(&mut root, &[work, "workspace-tools", "edits"], None);
            }
            if !self.has("list_skills") {
                field(&mut root, &[work, "skills"], None);
            }
            if !self.has("exec") {
                field(&mut root, &[work, "exec-and-sandbox"], None);
            } else if self.has("list_secrets") && self.has("request_secret") && !self.has("resolve_target") {
                field(&mut root, &[work, "exec-and-sandbox", "secrets"],
                      Some("Never inline secrets. Check list_secrets, use request_secret for missing or expired credentials, and pass authorized aliases in secret_env."));
            } else if !self.has("list_secrets") || !self.has("request_secret") {
                field(&mut root, &[work, "exec-and-sandbox", "secrets"],
                      Some("Never inline secrets or request plaintext credentials in chat. Use only available authorized secret aliases."));
            }
            if !self.has("schedule_tx") {
                field(&mut root, &[core, "decision-modes", "schedule"], None);
                field(&mut root, &[work, "targets"], Some("The first target-bound action binds the Thread. Never switch hosts silently."));
                field(&mut root, &[work, "objectives-and-scheduling", "schedule"], None);
            }
            if !self.has("objective_create") && !self.has("objective_update") {
                if !self.has("schedule_tx") {
                    field(&mut root, &[work, "objectives-and-scheduling"], None);
                } else {
                    for key in ["objective-create", "objective-update"] {
                        field(&mut root, &[work, "objectives-and-scheduling", key], None);
                    }
                }
            }
            root.to_string()
        })
    }

    pub(super) fn project_protocol(&self, root: &mut SExpr) {
        if !self.has("objective_create") && !self.has("objective_update") {
            field(root, &["objective-contract"], None);
        }
        if !self.has("schedule_tx") {
            field(root, &["response-contract", "schedule"], None);
            field(root, &["model-selection-contract", "rule"],
                  Some("route frozen by Runtime (task > session > primary). Unauthorized models are rejected."));
            field(root, &["thread-scheduler-contract", "ops"],
                  Some("direct tools inherit evaluate.thread.id. Continue steering_draft from draft and input without assuming unexecuted tools."));
        }
        if self.has("schedule_tx") && !self.has("steer") {
            field(root, &["thread-scheduler-contract", "ops"],
                  Some("direct tools inherit evaluate.thread.id. schedule_tx is exclusive. Continue steering_draft from draft and input without assuming unexecuted tools."));
        }
        if !self.has("send_message") || !self.has("session_signal") {
            field(root, &["session-output-contract"], None);
            field(root, &["routing-contract", "rule"],
                  Some("Context owns shared Mind. Answer active-session or return typed infer value to parent Plan. context_tx commits serialize per Context."));
        }
        if !self.has("principal") {
            field(root, &["identity-contract", "authority"],
                  Some("kernel.active-principal, session-directory.principals and observation.principal are authoritative. Never guess identity."));
        }
        if !self.has("list_skills") {
            field(root, &["skill-discovery-contract"], None);
        }
    }

    pub(super) fn project_definitions(&self, tools: &mut [ToolDefinition]) {
        for tool in tools {
            match tool.name.as_str() {
                "exec" if !self.has("resolve_target") => {
                    tool.description = "Run a shell command in the OS sandbox. Prefer available dedicated file tools. Escalate only for needed grants. Use background=true for long tasks, never shell '&'. Verify completion separately.".into();
                }
                "no_reply" if !self.has("schedule_tx") && !self.has("delegate") => {
                    tool.description = "Use alone to end intentionally (silent) or await a verified background job or pending event (wait). Never wait during a dialogue turn or poll independent work.".into();
                }
                "no_reply" if !self.has("schedule_tx") => {
                    tool.description = "Use alone to end intentionally (silent) or await an existing verified background job, attached delegation or pending event (wait). Never wait during a dialogue turn or poll independent work.".into();
                }
                _ => {}
            }
        }
    }
}

#[test]
fn mobile_directory_keeps_cloud_only_hosts_and_cross_node_tools_conservative() {
    let mut tools = ToolGuidance::new(
        crate::config::MINI_TOOLS
            .iter()
            .map(|name| (*name).to_string())
            .collect(),
    );
    let local: Vec<_> = ["read", "edit", "search", "write", "exec", "list_skills"]
        .into_iter()
        .map(String::from)
        .collect();
    assert!(tools.can_omit_mobile_directory(&local));
    assert!(!tools.can_omit_mobile_directory(&["read_resource".into(), "read_url".into()]));
    for name in ["delegate", crate::user_input::TOOL_NAME] {
        tools.names.insert(name.into());
        assert!(tools.can_omit_mobile_directory(&local));
    }
    for name in [
        "schedule_tx",
        "transfer",
        "host_morphz",
        "mobile_sensors",
        "extension",
    ] {
        tools.names.insert(name.into());
        assert!(!tools.can_omit_mobile_directory(&local), "{name}");
        tools.names.remove(name);
    }
}

fn field(root: &mut SExpr, path: &[&str], instruction: Option<&str>) {
    let Some((key, parent)) = path.split_last() else {
        return;
    };
    let Some(SExpr::List(items)) = root.get_path_mut(parent) else {
        return;
    };
    let index = items.iter().position(|item| {
        matches!(item, SExpr::List(parts)
        if matches!(parts.first(), Some(SExpr::Atom(tag)) if tag == key))
    });
    if let Some(index) = index {
        match instruction {
            None => {
                items.remove(index);
            }
            Some(text) => {
                items[index] = SExpr::List(vec![
                    SExpr::Atom((*key).to_string()),
                    SExpr::Atom(text.into()),
                ]);
            }
        }
    }
}
