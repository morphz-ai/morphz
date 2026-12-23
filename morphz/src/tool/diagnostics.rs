use super::*;
use crate::tool::core::{Tool, ToolExecutionClass, ToolExecutionRouting};
use std::process::Stdio;
use std::time::Duration;

const DEFAULT_MAX_DIAGNOSTICS: usize = 50;
const MAX_DIAGNOSTICS: usize = 200;
const DEFAULT_DIAG_TIMEOUT_SECS: u64 = 45;
const MAX_DIAG_TIMEOUT_SECS: u64 = 120;

/// Runs on-demand language diagnostics (TypeScript, Rust, Python) against an
/// authorized workspace directory and returns bounded structured findings.
pub struct DiagnosticsTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
}

impl DiagnosticsTool {
    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[derive(Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::tool) enum DiagnosticsKind {
    #[default]
    Auto,
    Typescript,
    Rust,
    Python,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct DiagnosticsArgs {
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    kind: DiagnosticsKind,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    max_diagnostics: Option<usize>,
    #[serde(default)]
    timeout_secs: Option<u64>,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct StructuredDiagnostic {
    pub path: String,
    pub line: Option<usize>,
    pub column: Option<usize>,
    pub severity: String,
    pub code: Option<String>,
    pub message: String,
}

#[async_trait::async_trait]
impl Tool for DiagnosticsTool {
    fn name(&self) -> &str {
        "diagnostics"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "diagnostics".to_string(),
            description: "Run on-demand compiler or typechecker diagnostics (TypeScript tsc, Rust cargo check, Python pyright/ruff) and return bounded structured findings.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "cwd": { "type": "string", "default": "." },
                    "kind": { "type": "string", "enum": ["auto", "typescript", "rust", "python"], "default": "auto" },
                    "paths": { "type": "array", "items": { "type": "string" } },
                    "max_diagnostics": { "type": "integer", "minimum": 1, "maximum": MAX_DIAGNOSTICS, "default": DEFAULT_MAX_DIAGNOSTICS },
                    "timeout_secs": { "type": "integer", "minimum": 5, "maximum": MAX_DIAG_TIMEOUT_SECS, "default": DEFAULT_DIAG_TIMEOUT_SECS },
                    "approval_scope": { "type": "string", "enum": ["once", "thread", "objective", "session"], "default": "thread" }
                }
            }),
        }
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::ThreadTarget
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: DiagnosticsArgs = if arguments.trim().is_empty() {
            DiagnosticsArgs::default()
        } else {
            serde_json::from_str(arguments)?
        };
        let cwd = args.cwd.as_deref().unwrap_or(".");
        let mut req = self
            .permissions
            .approval_requirement_for_path(cwd, FilesystemAccess::Read, self.name(), "diagnostics")?
            .1;
        if let Some(req) = req.as_mut() {
            req.requested_scope = args.approval_scope;
        }
        Ok(req)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: DiagnosticsArgs = if arguments.trim().is_empty() {
            DiagnosticsArgs::default()
        } else {
            serde_json::from_str(arguments)?
        };
        let cwd = self
            .permissions
            .authorize_path(
                args.cwd.as_deref().unwrap_or("."),
                FilesystemAccess::Read,
                self.name(),
                "diagnostics",
                approval_context(),
            )
            .await?;
        if !cwd.is_dir() {
            return Err(format!("diagnostics cwd '{}' is not a directory", cwd.display()).into());
        }

        let max_diagnostics = args
            .max_diagnostics
            .unwrap_or(DEFAULT_MAX_DIAGNOSTICS)
            .clamp(1, MAX_DIAGNOSTICS);
        let timeout_secs = args
            .timeout_secs
            .unwrap_or(DEFAULT_DIAG_TIMEOUT_SECS)
            .clamp(5, MAX_DIAG_TIMEOUT_SECS);

        let kind = match args.kind {
            DiagnosticsKind::Auto => match detect_diagnostics_kind(&cwd) {
                Some(detected) => detected,
                None => {
                    return Ok(serde_json::json!({
                        "status": "tool_unavailable",
                        "kind": "auto",
                        "reason": "no tsconfig.json, Cargo.toml, or pyproject.toml/pyrightconfig.json detected in cwd",
                        "diagnostics": [],
                        "total_count": 0,
                        "truncated": false
                    })
                    .to_string());
                }
            },
            explicit => explicit,
        };

        let (program, cmd_args, label) = match kind {
            DiagnosticsKind::Typescript => {
                let local_tsc = cwd.join("node_modules/.bin/tsc");
                let program = if local_tsc.is_file() {
                    local_tsc.to_string_lossy().into_owned()
                } else {
                    "tsc".to_string()
                };
                (program, vec!["--noEmit", "--pretty", "false"], "typescript")
            }
            DiagnosticsKind::Rust => (
                "cargo".to_string(),
                vec!["check", "--message-format=json"],
                "rust",
            ),
            DiagnosticsKind::Python => ("pyright".to_string(), vec!["--outputjson"], "python"),
            DiagnosticsKind::Auto => unreachable!(),
        };

        let remove_sensitive_env = self.permissions.profile().shell_environment_policy
            == ShellEnvironmentPolicy::RemoveSensitive;
        let (output, actual_runner) = match run_diag_command(
            &cwd,
            &program,
            &cmd_args,
            timeout_secs,
            remove_sensitive_env,
        )
        .await
        {
            Ok(out) => (out, program),
            Err(DiagRunError::NotFound) if kind == DiagnosticsKind::Python => {
                match run_diag_command(
                    &cwd,
                    "ruff",
                    &["check", "--output-format=json"],
                    timeout_secs,
                    remove_sensitive_env,
                )
                .await
                {
                    Ok(out) => (out, "ruff".to_string()),
                    Err(DiagRunError::NotFound) => {
                        return Ok(tool_unavailable_json(
                            label,
                            "neither pyright nor ruff is installed in PATH",
                        ));
                    }
                    Err(DiagRunError::Timeout) => return Ok(timeout_json(label, timeout_secs)),
                    Err(DiagRunError::Spawn(msg)) => return Err(msg.into()),
                }
            }
            Err(DiagRunError::NotFound) => {
                return Ok(tool_unavailable_json(
                    label,
                    &format!("executable '{program}' was not found"),
                ));
            }
            Err(DiagRunError::Timeout) => return Ok(timeout_json(label, timeout_secs)),
            Err(DiagRunError::Spawn(msg)) => return Err(msg.into()),
        };

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let mut parsed = match kind {
            DiagnosticsKind::Typescript => parse_tsc_diagnostics(&stdout),
            DiagnosticsKind::Rust => parse_cargo_json_diagnostics(&stdout),
            DiagnosticsKind::Python => {
                if actual_runner == "ruff" {
                    parse_ruff_json_diagnostics(&stdout)
                } else {
                    parse_pyright_json_diagnostics(&stdout)
                }
            }
            DiagnosticsKind::Auto => Vec::new(),
        };
        if parsed.is_empty()
            && !output.status.success()
            && !stderr.trim().is_empty()
            && kind == DiagnosticsKind::Typescript
        {
            parsed = parse_tsc_diagnostics(&stderr);
        }

        if !args.paths.is_empty() {
            let filters: Vec<String> = args
                .paths
                .iter()
                .map(|p| p.trim().trim_start_matches("./").to_string())
                .filter(|p| !p.is_empty())
                .collect();
            parsed.retain(|d| {
                let norm = d.path.trim_start_matches("./");
                filters.iter().any(|f| {
                    norm == f
                        || norm.ends_with(&format!("/{f}"))
                        || norm.starts_with(&format!("{f}/"))
                })
            });
        }

        let total_count = parsed.len();
        let truncated = total_count > max_diagnostics;
        parsed.truncate(max_diagnostics);

        Ok(serde_json::json!({
            "status": if output.status.success() && total_count == 0 { "clean" } else { "diagnostics" },
            "kind": label,
            "runner": actual_runner,
            "exit_code": output.status.code(),
            "diagnostics": parsed,
            "total_count": total_count,
            "truncated": truncated,
            "stderr_tail": if total_count == 0 && !output.status.success() {
                Some(tail_chars(stderr.trim(), 1_500))
            } else {
                None::<String>
            }
        })
        .to_string())
    }
}

fn detect_diagnostics_kind(cwd: &Path) -> Option<DiagnosticsKind> {
    if cwd.join("tsconfig.json").is_file() {
        Some(DiagnosticsKind::Typescript)
    } else if cwd.join("Cargo.toml").is_file() {
        Some(DiagnosticsKind::Rust)
    } else if cwd.join("pyproject.toml").is_file() || cwd.join("pyrightconfig.json").is_file() {
        Some(DiagnosticsKind::Python)
    } else {
        None
    }
}

enum DiagRunError {
    NotFound,
    Timeout,
    Spawn(String),
}

async fn run_diag_command(
    cwd: &Path,
    program: &str,
    args: &[&str],
    timeout_secs: u64,
    remove_sensitive_env: bool,
) -> Result<std::process::Output, DiagRunError> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.current_dir(cwd)
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if remove_sensitive_env {
        for (key, _) in std::env::vars_os() {
            if let Some(name) = key.to_str() {
                if crate::tool::is_sensitive_environment_name(name) {
                    cmd.env_remove(&key);
                }
            }
        }
    }
    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| DiagRunError::Timeout)?
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                DiagRunError::NotFound
            } else {
                DiagRunError::Spawn(format!("failed to run '{program}': {err}"))
            }
        })?;
    Ok(output)
}

fn tool_unavailable_json(kind: &str, reason: &str) -> String {
    serde_json::json!({
        "status": "tool_unavailable",
        "kind": kind,
        "reason": reason,
        "diagnostics": [],
        "total_count": 0,
        "truncated": false
    })
    .to_string()
}

fn timeout_json(kind: &str, timeout_secs: u64) -> String {
    serde_json::json!({
        "status": "timeout",
        "kind": kind,
        "reason": format!("diagnostics timed out after {timeout_secs}s"),
        "diagnostics": [],
        "total_count": 0,
        "truncated": false
    })
    .to_string()
}

pub(crate) fn parse_tsc_diagnostics(output: &str) -> Vec<StructuredDiagnostic> {
    let mut result = Vec::new();
    for line in output.lines() {
        // Format: path/to/file.ts(line,col): error TS2345: message
        let Some(paren_open) = line.rfind("): ") else {
            continue;
        };
        let prefix = &line[..paren_open];
        let Some(loc_open) = prefix.rfind('(') else {
            continue;
        };
        let path = prefix[..loc_open].trim();
        let loc = &prefix[loc_open + 1..];
        let mut loc_parts = loc.split(',');
        let (Some(line_str), Some(col_str)) = (loc_parts.next(), loc_parts.next()) else {
            continue;
        };
        let (Ok(line_num), Ok(col_num)) = (
            line_str.trim().parse::<usize>(),
            col_str.trim().parse::<usize>(),
        ) else {
            continue;
        };
        let rest = &line[paren_open + 3..];
        let Some((head, msg)) = rest.split_once(": ") else {
            continue;
        };
        let mut head_parts = head.split_whitespace();
        let severity = head_parts.next().unwrap_or("error").to_ascii_lowercase();
        let code = head_parts.next().map(ToString::to_string);
        result.push(StructuredDiagnostic {
            path: path.to_string(),
            line: Some(line_num),
            column: Some(col_num),
            severity,
            code,
            message: msg.trim().to_string(),
        });
    }
    result
}

pub(crate) fn parse_cargo_json_diagnostics(output: &str) -> Vec<StructuredDiagnostic> {
    let mut result = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        if val.get("reason").and_then(|v| v.as_str()) != Some("compiler-message") {
            continue;
        }
        let Some(msg_obj) = val.get("message") else {
            continue;
        };
        let level = msg_obj
            .get("level")
            .and_then(|v| v.as_str())
            .unwrap_or("warning");
        if !matches!(level, "error" | "warning") {
            continue;
        }
        let message = msg_obj
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let code = msg_obj
            .get("code")
            .and_then(|c| c.get("code"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let primary_span = msg_obj
            .get("spans")
            .and_then(|s| s.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|sp| sp.get("is_primary").and_then(|b| b.as_bool()) == Some(true))
                    .or_else(|| arr.first())
            });
        let path = primary_span
            .and_then(|sp| sp.get("file_name"))
            .and_then(|v| v.as_str())
            .unwrap_or("<crate>")
            .to_string();
        let line_num = primary_span
            .and_then(|sp| sp.get("line_start"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let col_num = primary_span
            .and_then(|sp| sp.get("column_start"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        result.push(StructuredDiagnostic {
            path,
            line: line_num,
            column: col_num,
            severity: level.to_string(),
            code,
            message,
        });
    }
    result
}

pub(crate) fn parse_pyright_json_diagnostics(output: &str) -> Vec<StructuredDiagnostic> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(output) else {
        return Vec::new();
    };
    let Some(items) = val.get("generalDiagnostics").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let path = item.get("file")?.as_str()?.to_string();
            let message = item.get("message")?.as_str()?.to_string();
            let severity = item
                .get("severity")
                .and_then(|v| v.as_str())
                .unwrap_or("error")
                .to_string();
            let line = item
                .pointer("/range/start/line")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize + 1);
            let column = item
                .pointer("/range/start/character")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize + 1);
            let code = item
                .get("rule")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            Some(StructuredDiagnostic {
                path,
                line,
                column,
                severity,
                code,
                message,
            })
        })
        .collect()
}

pub(crate) fn parse_ruff_json_diagnostics(output: &str) -> Vec<StructuredDiagnostic> {
    let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(output) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let path = item.get("filename")?.as_str()?.to_string();
            let message = item.get("message")?.as_str()?.to_string();
            let code = item
                .get("code")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let line = item
                .pointer("/location/row")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            let column = item
                .pointer("/location/column")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            Some(StructuredDiagnostic {
                path,
                line,
                column,
                severity: "warning".to_string(),
                code,
                message,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_tsc_cargo_pyright_and_ruff_formats() {
        let tsc = "src/App.tsx(42,13): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/util.ts(10,5): warning TS6133: 'unused' is declared.\n";
        let ts_diags = parse_tsc_diagnostics(tsc);
        assert_eq!(ts_diags.len(), 2);
        assert_eq!(ts_diags[0].path, "src/App.tsx");
        assert_eq!(ts_diags[0].line, Some(42));
        assert_eq!(ts_diags[0].column, Some(13));
        assert_eq!(ts_diags[0].code.as_deref(), Some("TS2322"));

        let cargo = serde_json::json!({
            "reason": "compiler-message",
            "message": {
                "level": "error",
                "message": "mismatched types",
                "code": { "code": "E0308" },
                "spans": [{ "file_name": "src/lib.rs", "line_start": 18, "column_start": 9, "is_primary": true }]
            }
        })
        .to_string();
        let rs_diags = parse_cargo_json_diagnostics(&cargo);
        assert_eq!(rs_diags.len(), 1);
        assert_eq!(rs_diags[0].path, "src/lib.rs");
        assert_eq!(rs_diags[0].code.as_deref(), Some("E0308"));

        let pyright = serde_json::json!({
            "generalDiagnostics": [{
                "file": "app/main.py",
                "severity": "error",
                "message": "Undefined var",
                "rule": "reportUndefinedVariable",
                "range": { "start": { "line": 4, "character": 2 } }
            }]
        })
        .to_string();
        let py_diags = parse_pyright_json_diagnostics(&pyright);
        assert_eq!(py_diags.len(), 1);
        assert_eq!(py_diags[0].line, Some(5));
        assert_eq!(py_diags[0].column, Some(3));

        let ruff = serde_json::json!([{
            "filename": "app/main.py",
            "code": "F401",
            "message": "`os` imported but unused",
            "location": { "row": 1, "column": 8 }
        }])
        .to_string();
        let rf_diags = parse_ruff_json_diagnostics(&ruff);
        assert_eq!(rf_diags.len(), 1);
        assert_eq!(rf_diags[0].code.as_deref(), Some("F401"));
    }

    #[tokio::test]
    async fn diagnostics_returns_tool_unavailable_gracefully_in_empty_dir() {
        let dir = TempDir::new().unwrap();
        let config = PermissionConfig {
            workspace_root: dir.path().to_string_lossy().into_owned(),
            ..Default::default()
        };
        let tool = DiagnosticsTool::new_with_permissions(broker_from_config(Arc::new(config)));
        let out: serde_json::Value =
            serde_json::from_str(&tool.execute("{}").await.unwrap()).unwrap();
        assert_eq!(out["status"], "tool_unavailable");
        assert_eq!(out["total_count"], 0);
    }
}
