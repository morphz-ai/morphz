use crate::memory::{ExecutionTargetKind, ExecutionTargetRecord};

pub(crate) const PREFIX: &str = "browser-edge-";
pub(crate) const WORKSPACE: &str = "/workspace";
pub(crate) const CAPABILITIES: &[&str] = &[
    "read",
    "list_files",
    "write",
    "edit",
    "transfer",
    "browser_csv_stats",
];

pub(crate) fn is_browser_edge(id: &str) -> bool {
    id.starts_with(PREFIX)
}

pub(crate) fn accepts_session(target: &ExecutionTargetRecord, session_id: &str) -> bool {
    !is_browser_edge(&target.id)
        || (target.kind == ExecutionTargetKind::EdgeNode
            && target.provider_node_id.as_deref() == Some(target.id.as_str())
            && target.metadata["session_id"].as_str() == Some(session_id))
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

pub(crate) struct BrowserCsvStats;

#[async_trait::async_trait]
impl crate::tool::Tool for BrowserCsvStats {
    fn name(&self) -> &str {
        "browser_csv_stats"
    }

    fn definition(&self) -> crate::llm::ToolDefinition {
        crate::llm::ToolDefinition {
            name: self.name().into(),
            description: "Count rows and columns of a UTF-8 CSV on a Browser Edge Target. Optionally sum one numeric column by its header. The CSV is streamed in the browser; raw rows are not returned.".into(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "sum_column": {"type": "string"}
                },
                "required": ["path"]
            }),
        }
    }

    fn retry_safety(&self) -> crate::memory::ExecutionRetrySafety {
        crate::memory::ExecutionRetrySafety::Idempotent
    }

    async fn execute(
        &self,
        _arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        Err("browser_csv_stats requires a Browser Edge Target".into())
    }
}
