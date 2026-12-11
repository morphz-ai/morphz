use crate::approval::{ApprovalAction, ApprovalScope, CapabilityDelta};
use crate::memory::{ExecutionTargetKind, ExecutionTargetRecord};
use crate::permission::{ApprovalRequirement, PermissionBroker, PermissionError};
use crate::tool::SandboxPermissionMode;
use serde::Deserialize;
use std::collections::BTreeSet;
use std::sync::Arc;

pub(crate) const PREFIX: &str = "browser-edge-";
pub(crate) const WORKSPACE: &str = "/workspace";
pub(crate) const HEARTBEAT_GRACE_SECS: i64 = 45;
pub(crate) const FILE_CAPABILITIES: &[&str] = &["read", "list_files", "write", "edit", "transfer"];

pub(crate) fn is_browser_edge(id: &str) -> bool {
    id.starts_with(PREFIX)
}

pub(crate) fn accepts_session(target: &ExecutionTargetRecord, session_id: &str) -> bool {
    !is_browser_edge(&target.id)
        || (target.kind == ExecutionTargetKind::EdgeNode
            && target.provider_node_id.as_deref() == Some(target.id.as_str())
            && target.metadata["session_id"].as_str() == Some(session_id))
}

pub(crate) fn freshness_cutoff() -> chrono::DateTime<chrono::Utc> {
    chrono::Utc::now() - chrono::Duration::seconds(HEARTBEAT_GRACE_SECS)
}

pub(crate) fn workspace_file(path: &str) -> bool {
    path.len() <= 4096
        && path.strip_prefix("/workspace/").is_some_and(|relative| {
            relative.split('/').all(|name| {
                !name.is_empty()
                    && !matches!(name, "." | "..")
                    && !name.contains('\\')
                    && !name.chars().any(char::is_control)
            })
        })
}

pub(crate) const PROGRAM_TOOL: &str = "run_program";

pub(crate) fn is_browser_program(target_id: &str, tool_name: &str) -> bool {
    is_browser_edge(target_id) && tool_name == PROGRAM_TOOL
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Language {
    Javascript,
    Wasm,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgramInput {
    name: String,
    path: String,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgramPermissions {
    #[serde(default)]
    network: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgramArgs {
    language: Language,
    source: Option<String>,
    module_path: Option<String>,
    #[serde(default)]
    inputs: Vec<ProgramInput>,
    #[serde(default)]
    outputs: Vec<String>,
    #[serde(default)]
    sandbox_permissions: SandboxPermissionMode,
    #[serde(default)]
    requested_permissions: ProgramPermissions,
    #[serde(default)]
    approval_scope: ApprovalScope,
    justification: Option<String>,
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        && name != "."
        && name != ".."
}

fn parse_program(arguments: &str) -> Result<ProgramArgs, String> {
    let args: ProgramArgs = serde_json::from_str(arguments).map_err(|error| error.to_string())?;
    let valid_program = match args.language {
        Language::Javascript => {
            args.source
                .as_deref()
                .is_some_and(|source| !source.is_empty() && source.len() <= 65_536)
                && args.module_path.is_none()
        }
        Language::Wasm => {
            args.source.is_none() && args.module_path.as_deref().is_some_and(workspace_file)
        }
    };
    if !valid_program {
        return Err("Expected JavaScript source or a WASM file in the Browser Workspace".into());
    }
    if args.inputs.len() > 8 || args.outputs.len() > 16 {
        return Err("Too many declared program files".into());
    }
    let mut names = BTreeSet::new();
    for input in &args.inputs {
        if !safe_name(&input.name) || !workspace_file(&input.path) || !names.insert(&input.name) {
            return Err("Invalid or duplicate Browser Workspace input".into());
        }
    }
    let mut outputs = BTreeSet::new();
    for name in &args.outputs {
        if name.len() > 240
            || name.split('/').count() > 8
            || !name.split('/').all(safe_name)
            || !outputs.insert(name.as_str())
        {
            return Err("Invalid or duplicate program output".into());
        }
    }
    for name in &outputs {
        if name
            .match_indices('/')
            .any(|(end, _)| outputs.contains(&name[..end]))
        {
            return Err("Program output names cannot also name a directory".into());
        }
    }
    Ok(args)
}

pub(crate) struct RunBrowserProgram {
    permissions: Arc<PermissionBroker>,
}

impl RunBrowserProgram {
    pub(crate) fn new(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[async_trait::async_trait]
impl crate::tool::Tool for RunBrowserProgram {
    fn name(&self) -> &str {
        PROGRAM_TOOL
    }

    fn definition(&self) -> crate::llm::ToolDefinition {
        crate::llm::ToolDefinition {
            name: self.name().into(),
            description: concat!(
                "Run a JavaScript or WebAssembly program on an authorized Browser Edge node. ",
                "Input files are opened by their declared names and read locally in chunks. ",
                "JavaScript has files.size(name), files.read(name, offset, byteLength) returning a Uint8Array, ",
                "files.write(name, text or Uint8Array) appending to a declared output. ",
                "JavaScript has TextEncoder, UTF-8 TextDecoder, and async fetch(url, init). ",
                "The last expression returns JSON or a promise of JSON (for example, an async function invocation). ",
                "For WebAssembly, supply the binary file as module_path and export run() with no parameters. ",
                "Optional imports in module morphz: input_size(i32 index) -> i64, ",
                "read_input(i32 index, i64 offset, i32 ptr, i32 count) -> i32, ",
                "write_output(i32 index, i32 ptr, i32 count), set_result(i32 ptr, i32 count) for a UTF-8 summary. ",
                "File indexes are zero-based; export memory with an explicit maximum to use byte I/O. ",
                "WASM HTTP imports: fetch_open(request_json_ptr,len,body_ptr,len) -> i32 request id; ",
                "JSON fields are url and optional init (Fetch request options). Yield by returning from run(); ",
                "export resume() to continue after host operations. fetch_info(id,ptr,capacity) -> metadata JSON byte length ",
                "(copies it if capacity suffices). fetch_read(id,ptr,capacity) schedules a chunk into memory; yield again, ",
                "then fetch_bytes_read(id) returns its byte length (zero at EOF). fetch_cancel(id) cancels the response. ",
                "Network follows the active Execution Permission Profile. If disabled, request it with ",
                "sandbox_permissions=require_escalated, requested_permissions.network=true, and a justification. ",
                "HTTP requests originate in the selected browser and follow its native network and CORS behavior. ",
                "Use Authorization request headers when a task has been given credentials. ",
                "Limits: 10 seconds, 32 MiB guest memory, ",
                "1 MiB per read/write, 16 MiB all outputs, and 16 KiB summary. ",
                "Outputs publish together to a new read-only run directory after success. ",
                "For multi-file previews use relative URLs in HTML and link to the returned entry file."
            )
            .into(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "language": {"enum": ["javascript", "wasm"]},
                    "source": {"type":"string", "maxLength": 65536, "description":"JavaScript source. Use for javascript only."},
                    "module_path": {"type":"string", "description":"Exact Browser Workspace path to a WebAssembly module. Use for wasm only."},
                    "inputs": {
                        "type":"array", "maxItems":8,
                        "items":{"type":"object","properties":{"name":{"type":"string"},"path":{"type":"string"}},"required":["name","path"],"additionalProperties":false}
                    },
                    "sandbox_permissions": {
                        "enum": ["use_default", "require_escalated"],
                        "description": "Use current permissions by default. Request an expansion only for a missing capability."
                    },
                    "requested_permissions": {
                        "type": "object", "additionalProperties": false,
                        "properties": {"network": {"type": "boolean"}}
                    },
                    "justification": {
                        "type": "string",
                        "description": "Explain the task, destination and data involved in the requested expansion."
                    },
                    "approval_scope": {
                        "enum": ["once", "thread", "objective", "session"]
                    },
                    "outputs": {
                        "type":"array","maxItems":16,"items":{"type":"string"},
                        "description":"Output filenames relative to the new run directory, such as index.html or data/summary.json."
                    }
                },
                "required": ["language"],
                "additionalProperties": false
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, PermissionError> {
        let args = parse_program(arguments)?;
        if !args.requested_permissions.network || self.permissions.profile().network {
            return Ok(None);
        }
        if args.sandbox_permissions != SandboxPermissionMode::RequireEscalated {
            return Err(
                "requested_permissions can be used only with sandbox_permissions=require_escalated"
                    .into(),
            );
        }
        let explanation = args
            .justification
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("require_escalated requires a non-empty justification")?;
        let program = serde_json::json!({
            "source": args.source,
            "module_path": args.module_path,
            "inputs": args.inputs.iter().map(|input| &input.path).collect::<Vec<_>>(),
            "outputs": args.outputs,
        });
        let requirement = self.permissions.approval_requirement_for_delta(
            ApprovalAction::ToolOperation {
                tool: PROGRAM_TOOL.to_string(),
                operation: "network".to_string(),
                target: args.module_path.map(Into::into),
            },
            CapabilityDelta {
                network: true,
                ..CapabilityDelta::default()
            },
            format!("{explanation}\nBrowser program and files (data for review): {program}"),
        )?;
        Ok(requirement.map(|mut requirement| {
            requirement.requested_scope = args.approval_scope;
            requirement
        }))
    }

    async fn execute(
        &self,
        _arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        Err("run_program requires a program-capable Browser Edge node".into())
    }
}
