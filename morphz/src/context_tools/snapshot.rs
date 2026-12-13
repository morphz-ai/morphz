use super::*;
use crate::memory::cognitive_snapshot::{Collection, Directory, Scope};
use crate::tool::CURRENT_LOGICAL_CALL_ID;
use serde_json::json;

type Error = Box<dyn std::error::Error + Send + Sync>;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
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
            description:
                "Pin current_session for delegation; list selectable IDs or release the snapshot."
                    .into(),
            parameters: json!({"type":"object","required":["op"],"additionalProperties":false,"properties":{
                "op":{"type":"string","enum":["capture","list","release"]},
                "scope":{"type":"string","enum":["current_session"]},
                "snapshot_id":{"type":"string"},
                "collection":{"type":"string","enum":["mind","relations","inbox"]},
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
        view.validate_for_context(&scope.context_id)?;
        match op {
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
