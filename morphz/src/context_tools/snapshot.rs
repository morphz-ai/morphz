use super::*;
use crate::memory::cognitive_snapshot::{Collection, Directory, Scope};
use crate::tool::CURRENT_LOGICAL_CALL_ID;
use serde_json::json;

type Error = Box<dyn std::error::Error + Send + Sync>;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    Capabilities {},
    Help {},
    Audit {
        delegation_id: String,
        collection: crate::memory::cognitive_branch::AuditKind,
        #[serde(default = "default_page")]
        limit: usize,
        cursor: Option<String>,
    },
    Capture {
        scope: Source,
    },
    List {
        snapshot_id: String,
        collection: Collection,
        #[serde(default = "default_page")]
        limit: usize,
        cursor: Option<String>,
    },
    Release {
        snapshot_id: String,
    },
}

fn default_page() -> usize {
    50
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Source {
    CurrentSession,
}

pub(crate) struct ContextSnapshotTool(pub(crate) Arc<ContextEngine>);

#[async_trait::async_trait]
impl Tool for ContextSnapshotTool {
    fn name(&self) -> &str {
        "context_snapshot"
    }
    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }
    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Pin delegate input. Use help for examples.".into(),
            parameters: json!({"type":"object","required":["op"],"additionalProperties":false,"properties":{
                "op":{"type":"string","enum":["capture","list","release","audit","capabilities","help"]},
                "delegation_id":{"type":"string"},
                "scope":{"type":"string","enum":["current_session"]},
                "snapshot_id":{"type":"string"},
                "collection":{"type":"string","enum":["mind","relations","inbox","patch","execution","sources"]},
                "limit":{"type":"integer","minimum":1,"maximum":100},
                "cursor":{"type":"string"}
            }}),
        }
    }
    async fn execute(&self, arguments: &str) -> Result<String, Error> {
        let op: Operation = serde_json::from_str(arguments)?;
        let scope = Scope {
            context_id: CURRENT_CONTEXT_ID.try_with(Clone::clone)?,
            session_id: CURRENT_SESSION_ID.try_with(Clone::clone)?,
            principal_id: CURRENT_PRINCIPAL_ID
                .try_with(Clone::clone)?
                .ok_or("Authenticated snapshot Principal required")?,
        };
        let view = CURRENT_CONTEXT_VIEW_MANIFEST
            .try_with(Clone::clone)?
            .ok_or("Snapshot requires a Runtime Context View")?;
        crate::memory::cognitive_branch::reject_external(&[&scope.context_id, &scope.session_id])?;
        view.validate_for_context(&scope.context_id)?;
        match op {
            Operation::Capabilities {} | Operation::Help {} => {
                // Probe the authenticated store, not the client version. A
                // capability describes the protocol; it never grants a project.
                self.0
                    .snapshot_store()?
                    .cognitive_capture_head(&scope)
                    .await?;
                let mut result = json!({
                    "protocol":"cognitive_fork/v1",
                    "profiles":{
                        "normal":{"shared":true},
                        "sealed":{"external_input":false},
                        "independent":{"node":"yao_offline_v1","network":["off","pinned"],
                        "requires":"authorized workspace_ref","processes":false}
                    },
                    "snapshot":{"scope":"current_session","page":100,"max_members":crate::memory::cognitive_snapshot::MAX_MEMBERS},
                    "max_patch":256
                });
                if matches!(op, Operation::Help {}) {
                    result["capture"] = json!({"op":"capture","scope":"current_session"});
                    result["list"] = json!({"op":"list","snapshot_id":"<id>","collection":"mind"});
                    result["independent"] = json!({"profile":"independent","workspace_ref":"<authorized host handle>","network":"off"});
                    result["delegate"] = json!({"task":"<task>","execution":{"profile":"sealed"},
                        "initial_context":{"snapshot_id":"<id>","mind":{"base":"all","exclude":[]},
                        "inbox":{"base":"only","include":[]},"patch":[]}});
                    result["rules"]=json!("Use mind and inbox independently. all optionally excludes IDs, only requires include. Keep original order. Do not mix with context_scope. Unsupported inputs fail. Query audit by delegation_id.");
                    result["ordered_patch"] = json!({"add_frame":["id","body"],"replace_frame":["id","expected_revision","body"],
                        "remove_frame":["id"],"relate":["from","type","to"],"unrelate":["from","type","to"],"append_observation":["text"]});
                    result["patch_example"] =
                        json!({"op":"add_frame","id":"note","body":"(fact example)"});
                }
                Ok(result.to_string())
            }
            Operation::Audit {
                delegation_id,
                collection,
                limit,
                cursor,
            } => {
                let page = crate::memory::cognitive_branch::AuditRequest {
                    delegation_id,
                    collection,
                    limit,
                    cursor,
                };
                Ok(serde_json::to_string(
                    &self
                        .0
                        .snapshot_store()?
                        .audit_cognitive_branch(&scope, &page)
                        .await?,
                )?)
            }
            Operation::Capture {
                scope: Source::CurrentSession,
            } => {
                let route = CURRENT_CAUSAL_ROUTE
                    .try_with(Clone::clone)?
                    .ok_or("Missing snapshot causal route")?;
                let call = CURRENT_LOGICAL_CALL_ID.try_with(Clone::clone)?;
                // The assistant call was persisted after its own input View.
                let attempt = match &route.model_attempt_id {
                    Some(id) => id.clone(),
                    None => crate::tool::CURRENT_ATTEMPT_ID.try_with(Clone::clone)?,
                };
                if route.activation_id.is_empty() || call.is_empty() {
                    return Err("Missing snapshot command identity".into());
                }
                let command = crate::memory::cognitive_snapshot::hash(
                    b"capture-tool-v1",
                    &(&route.activation_id, &attempt, &call),
                )?;
                Ok(serde_json::to_string(
                    &self
                        .0
                        .capture_at_invocation(
                            &scope,
                            &view,
                            &command,
                            Some(format!("call_{attempt}")),
                        )
                        .await?,
                )?)
            }
            Operation::List {
                snapshot_id,
                collection,
                limit,
                cursor,
            } => {
                let page = Directory {
                    snapshot_id,
                    collection,
                    limit,
                    cursor,
                };
                Ok(serde_json::to_string(
                    &self
                        .0
                        .snapshot_store()?
                        .list_cognitive_snapshot(&scope, &page)
                        .await?,
                )?)
            }
            Operation::Release { snapshot_id } => {
                self.0
                    .snapshot_store()?
                    .release_cognitive_snapshot(&scope, &snapshot_id)
                    .await?;
                Ok(json!({"released":true,"snapshot_id":snapshot_id}).to_string())
            }
        }
    }
}

pub(crate) struct WorkspaceTool(pub(crate) Arc<ContextEngine>);
#[async_trait::async_trait]
impl Tool for WorkspaceTool {
    fn name(&self) -> &str {
        "fork_workspace"
    }
    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }
    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }
    fn definition(&self) -> ToolDefinition {
        ToolDefinition{
            name:self.name().into(),
            description:"Private offline Yao files. Read main.yao, tests.json, deps.lock. Write main.yao with expected_revision. Compile/test the pure Int expression over input; patch returns the replacement.".into(),
            parameters:json!({"type":"object","required":["op"],"additionalProperties":false,"properties":{
                "op":{"type":"string","enum":["read","write","compile","test","patch"]},
                "path":{"type":"string","enum":["main.yao","tests.json","deps.lock"]},
                "expected_revision":{"type":"integer","minimum":0},"text":{"type":"string"}
            }})
        }
    }
    async fn execute(&self, arguments: &str) -> Result<String, Error> {
        let route = CURRENT_CAUSAL_ROUTE
            .try_with(Clone::clone)?
            .ok_or("Missing workspace route")?;
        let call = CURRENT_LOGICAL_CALL_ID.try_with(Clone::clone)?;
        let attempt = route.model_attempt_id.ok_or("Missing workspace attempt")?;
        if route.activation_id.is_empty() || call.is_empty() || attempt.is_empty() {
            return Err("Missing workspace identity".into());
        }
        let request = crate::memory::fork_workspace::WorkspaceCall {
            context_id: CURRENT_CONTEXT_ID.try_with(Clone::clone)?,
            session_id: CURRENT_SESSION_ID.try_with(Clone::clone)?,
            principal: CURRENT_PRINCIPAL_ID
                .try_with(Clone::clone)?
                .ok_or("Missing workspace Principal")?,
            command: crate::memory::cognitive_snapshot::hash(
                b"workspace-command",
                &(route.activation_id, attempt, call),
            )?,
            operation: serde_json::from_str(arguments)?,
        };
        Ok(self
            .0
            .snapshot_store()?
            .operate_fork_workspace(&request)
            .await?
            .to_string())
    }
}
