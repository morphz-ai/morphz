use super::*;
use crate::tool::core::{Tool, ToolExecutionClass, ToolExecutionRouting};
use std::process::Stdio;
use std::time::Duration;

const GIT_CMD_TIMEOUT_SECS: u64 = 15;
const GIT_DEFAULT_STATUS_LIMIT: usize = 100;
const GIT_MAX_STATUS_LIMIT: usize = 500;
const GIT_DEFAULT_DIFF_BYTES: usize = 24_000;
const GIT_MAX_DIFF_BYTES: usize = 64_000;
const GIT_DEFAULT_LOG_LIMIT: usize = 20;
const GIT_MAX_LOG_LIMIT: usize = 100;
const GIT_LOG_RECORD_SEP: &str = "\x1e";
const GIT_LOG_FIELD_SEP: &str = "\x1f";

fn validate_git_ref_expr(raw: &str, field: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(format!("git {field} must be 1..=128 characters"));
    }
    if trimmed.starts_with('-') || trimmed.contains('\0') {
        return Err(format!("invalid git {field} '{trimmed}'"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '@' | '~' | '^' | '-'))
    {
        return Err(format!(
            "git {field} contains unsupported characters: '{trimmed}'"
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_git_pathspec(
    permissions: &PermissionBroker,
    repo_root: &Path,
    raw: &str,
) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.contains('\0') {
        return Err(format!("invalid git pathspec '{trimmed}'"));
    }
    let path = Path::new(trimmed);
    for comp in path.components() {
        match comp {
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(format!(
                    "git pathspec '{trimmed}' cannot escape repository root"
                ));
            }
            std::path::Component::Normal(seg) if seg == ".git" => {
                return Err("access to '.git' internals is denied".to_string());
            }
            _ => {}
        }
    }
    let joined = repo_root.join(path);
    match permissions
        .profile()
        .inspect_path(&joined.to_string_lossy(), FilesystemAccess::Read)
    {
        Ok(crate::permission::PathDecision::Denied(reason)) => return Err(reason),
        Ok(_) => {}
        Err(error) => return Err(error.to_string()),
    }
    Ok(trimmed.to_string())
}

async fn run_hardened_git(
    cwd: &Path,
    args: &[&str],
) -> Result<std::process::Output, Box<dyn std::error::Error + Send + Sync>> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("LC_ALL", "C")
        .args([
            "--no-pager",
            "--literal-pathspecs",
            "-c",
            "log.showSignature=false",
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-C",
        ])
        .arg(cwd)
        .args(args);
    // Git's numstat, path and commit lengths are untrusted, even with --max-count.
    // A partial record must never appear to be the end of a page.
    let run = async {
        use tokio::io::AsyncReadExt;
        const METADATA_BYTES: u64 = 4 * 1024 * 1024;
        let mut child = cmd.spawn()?;
        async fn read_pipe(
            pipe: impl tokio::io::AsyncRead + Unpin,
            max: u64,
        ) -> std::io::Result<Vec<u8>> {
            let mut data = Vec::new();
            pipe.take(max + 1).read_to_end(&mut data).await?;
            if data.len() as u64 > max {
                return Err(std::io::Error::other(
                    "Git output too large. Narrow the request to specific files or use stat_only.",
                ));
            }
            Ok(data)
        }
        let (out, err) = tokio::try_join!(
            read_pipe(child.stdout.take().unwrap(), METADATA_BYTES),
            read_pipe(child.stderr.take().unwrap(), GIT_MAX_DIFF_BYTES as u64)
        )?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>(std::process::Output {
            status,
            stdout: out,
            stderr: err,
        })
    };
    let output = tokio::time::timeout(Duration::from_secs(GIT_CMD_TIMEOUT_SECS), run)
        .await
        .map_err(|_| format!("git command timed out after {GIT_CMD_TIMEOUT_SECS}s"))?
        .map_err(|error| format!("failed to execute git: {error}"))?;
    Ok(output)
}

async fn ensure_git_repo(
    permissions: &PermissionBroker,
    cwd: &Path,
) -> Result<Option<PathBuf>, Box<dyn std::error::Error + Send + Sync>> {
    let out = run_hardened_git(cwd, &["rev-parse", "--show-toplevel"]).await?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
        if stderr.contains("not a git repository") {
            return Ok(None);
        }
        return Err(format!("git rev-parse failed: {}", stderr.trim()).into());
    }
    let root_text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if root_text.is_empty() {
        return Ok(None);
    }
    let root = PathBuf::from(root_text);
    if root != cwd
        && !matches!(
            permissions
                .profile()
                .inspect_path(&root.to_string_lossy(), FilesystemAccess::Read)?,
            crate::permission::PathDecision::Allowed(_)
        )
    {
        return Err("Git repository root is outside the authorized workspace".into());
    }
    Ok(Some(root))
}

async fn authorize_git_cwd(
    permissions: &PermissionBroker,
    cwd: Option<&str>,
    tool: &str,
    op: &str,
) -> Result<PathBuf, Box<dyn std::error::Error + Send + Sync>> {
    let target = cwd.unwrap_or(".");
    let path = permissions
        .authorize_path(target, FilesystemAccess::Read, tool, op, approval_context())
        .await?;
    if !path.is_dir() {
        return Err(format!("git cwd '{}' is not a directory", path.display()).into());
    }
    Ok(path)
}

pub struct GitReadTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
}

impl GitReadTool {
    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct GitStatusArgs {
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default = "default_true")]
    include_untracked: bool,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize)]
struct GitStatusEntry {
    path: String,
    index_status: String,
    worktree_status: String,
    renamed_from: Option<String>,
}

/// The three pre-existing read operations retain their path checks and
/// approval scopes. They share one model entry where shell Git is restricted.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum GitRead {
    Status(GitStatusArgs),
    Diff(GitDiffArgs),
    Log(GitLogArgs),
}

#[async_trait::async_trait]
impl Tool for GitReadTool {
    fn name(&self) -> &str {
        "git_read"
    }

    fn redundant_with_exec(&self, session: &str, principal: Option<&str>) -> bool {
        let profile = self
            .permissions
            .profile_for_session_and_principal(session, principal);
        profile.full_access() && !profile.enforce_protected_paths
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Read Git even when shell access to .git is restricted. Status/log page by cursor and limit. Diff takes mode, path or paths, base and head for range. Log accepts rev and path.".into(),
            parameters: serde_json::json!({
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action":{"type":"string","enum":["status","diff","log"]},
                    "cwd":{"type":"string"},
                    "cursor":{"type":"string"},
                    "limit":{"type":"integer","minimum":1},
                    "include_untracked":{"type":"boolean"},
                    "path":{"type":"string"},
                    "paths":{"type":"array","items":{"type":"string"}},
                    "rev":{"type":"string"},
                    "mode":{"type":"string","enum":["unstaged","staged","all","range"]},
                    "base":{"type":"string"},
                    "head":{"type":"string"},
                    "context_lines":{"type":"integer","minimum":0},
                    "stat_only":{"type":"boolean"},
                    "max_bytes":{"type":"integer","minimum":1,"maximum":GIT_MAX_DIFF_BYTES},
                    "approval_scope":{"type":"string","enum":["once","thread","objective","session"]}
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
        let (op, cwd, scope) = match serde_json::from_str::<GitRead>(arguments)? {
            GitRead::Status(a) => ("git_status", a.cwd, a.approval_scope),
            GitRead::Diff(a) => ("git_diff", a.cwd, a.approval_scope),
            GitRead::Log(a) => ("git_log", a.cwd, a.approval_scope),
        };
        let mut req = self
            .permissions
            .approval_requirement_for_path(
                cwd.as_deref().unwrap_or("."),
                FilesystemAccess::Read,
                self.name(),
                op,
            )?
            .1;
        if let Some(req) = req.as_mut() {
            req.requested_scope = scope;
        }
        Ok(req)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        match serde_json::from_str::<GitRead>(arguments)? {
            GitRead::Status(args) => self.status(args).await,
            GitRead::Diff(args) => self.diff(args).await,
            GitRead::Log(args) => self.log(args).await,
        }
    }
}
impl GitReadTool {
    async fn status(
        &self,
        args: GitStatusArgs,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let cwd = authorize_git_cwd(
            &self.permissions,
            args.cwd.as_deref(),
            self.name(),
            "git_status",
        )
        .await?;
        let Some(_repo_root) = ensure_git_repo(&self.permissions, &cwd).await? else {
            return Ok(serde_json::json!({
                "is_git_repo": false,
                "branch": null,
                "ahead": 0,
                "behind": 0,
                "entries": [],
                "total_entries": 0,
                "next_cursor": null,
                "truncated": false
            })
            .to_string());
        };
        let limit = args
            .limit
            .unwrap_or(GIT_DEFAULT_STATUS_LIMIT)
            .clamp(1, GIT_MAX_STATUS_LIMIT);
        let untracked_flag = if args.include_untracked {
            "--untracked-files=all"
        } else {
            "--untracked-files=no"
        };
        let out = run_hardened_git(
            &cwd,
            &["status", "--porcelain=v2", "--branch", "-z", untracked_flag],
        )
        .await?;
        if !out.status.success() {
            return Err(format!(
                "git status failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )
            .into());
        }
        let parsed = parse_porcelain_v2_z(&out.stdout, args.cursor.as_deref(), limit);
        let total_entries = parsed.total;
        let has_more = parsed.entries.len() > limit;
        let page: Vec<_> = parsed.entries.into_values().take(limit).collect();
        let next_cursor = if has_more {
            page.last().map(|e| e.path.clone())
        } else {
            None
        };
        Ok(serde_json::json!({
            "is_git_repo": true,
            "branch": parsed.branch,
            "ahead": parsed.ahead,
            "behind": parsed.behind,
            "entries": page,
            "total_entries": total_entries,
            "next_cursor": next_cursor,
            "truncated": has_more,
        })
        .to_string())
    }
}

struct ParsedStatus {
    branch: Option<String>,
    ahead: i64,
    behind: i64,
    entries: std::collections::BTreeMap<String, GitStatusEntry>,
    total: usize,
}

fn parse_porcelain_v2_z(bytes: &[u8], after: Option<&str>, limit: usize) -> ParsedStatus {
    let mut branch = None;
    let mut ahead = 0i64;
    let mut behind = 0i64;
    // Tracked and untracked records come from different sections of porcelain v2.
    // Retain only the next page and one lookahead, regardless of their order.
    let mut entries = std::collections::BTreeMap::new();
    let mut total = 0;
    let mut record = |entry: GitStatusEntry| {
        total += 1;
        if !after.is_some_and(|cursor| entry.path.as_str() <= cursor) {
            entries.insert(entry.path.clone(), entry);
            if entries.len() > limit + 1 {
                entries.pop_last();
            }
        }
    };
    let mut tokens = bytes
        .split(|b| *b == 0)
        .filter(|b| !b.is_empty())
        .map(String::from_utf8_lossy);
    while let Some(token) = tokens.next() {
        if let Some(rest) = token.strip_prefix("# branch.head ") {
            branch = Some(rest.to_string());
        } else if let Some(rest) = token.strip_prefix("# branch.ab ") {
            for part in rest.split_whitespace() {
                if let Some(a) = part.strip_prefix('+') {
                    ahead = a.parse::<i64>().unwrap_or(0);
                } else if let Some(b) = part.strip_prefix('-') {
                    behind = b.parse::<i64>().unwrap_or(0);
                }
            }
        } else if token.starts_with("1 ") || token.starts_with("u ") {
            // Standard modified or unmerged line; path is after 8 spaces (1) or 10 spaces (u).
            let expected_spaces = if token.starts_with("u ") { 10 } else { 8 };
            if let Some(idx) = nth_space_byte(&token, expected_spaces) {
                let xy = token.split_whitespace().nth(1).unwrap_or("..");
                let mut chars = xy.chars();
                let x = chars.next().unwrap_or('.').to_string();
                let y = chars.next().unwrap_or('.').to_string();
                record(GitStatusEntry {
                    path: token[idx + 1..].to_string(),
                    index_status: x,
                    worktree_status: y,
                    renamed_from: None,
                });
            }
        } else if token.starts_with("2 ") {
            if let Some(idx) = nth_space_byte(&token, 9) {
                let xy = token.split_whitespace().nth(1).unwrap_or("R.");
                let mut chars = xy.chars();
                let x = chars.next().unwrap_or('.').to_string();
                let y = chars.next().unwrap_or('.').to_string();
                let new_path = token[idx + 1..].to_string();
                let orig_path = tokens.next().map(|p| p.into_owned());
                record(GitStatusEntry {
                    path: new_path,
                    index_status: x,
                    worktree_status: y,
                    renamed_from: orig_path,
                });
            }
        } else if let Some(path) = token.strip_prefix("? ") {
            record(GitStatusEntry {
                path: path.to_string(),
                index_status: "?".to_string(),
                worktree_status: "?".to_string(),
                renamed_from: None,
            });
        } else if let Some(path) = token.strip_prefix("! ") {
            record(GitStatusEntry {
                path: path.to_string(),
                index_status: "!".to_string(),
                worktree_status: "!".to_string(),
                renamed_from: None,
            });
        }
    }

    ParsedStatus {
        branch,
        ahead,
        behind,
        entries,
        total,
    }
}

fn nth_space_byte(s: &str, n: usize) -> Option<usize> {
    let mut seen = 0usize;
    for (idx, b) in s.bytes().enumerate() {
        if b == b' ' {
            seen += 1;
            if seen == n {
                return Some(idx);
            }
        }
    }
    None
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum GitDiffMode {
    #[default]
    Unstaged,
    Staged,
    All,
    Range,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct GitDiffArgs {
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    mode: GitDiffMode,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    head: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    context_lines: Option<usize>,
    #[serde(default)]
    max_bytes: Option<usize>,
    #[serde(default)]
    stat_only: bool,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

#[derive(Serialize)]
struct GitDiffFileStat {
    path: String,
    added: Option<usize>,
    removed: Option<usize>,
    binary: bool,
}

impl GitReadTool {
    async fn diff(
        &self,
        args: GitDiffArgs,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let cwd = authorize_git_cwd(
            &self.permissions,
            args.cwd.as_deref(),
            self.name(),
            "git_diff",
        )
        .await?;
        let mut raw_pathspecs = Vec::new();
        if let Some(single) = args.path.as_deref() {
            raw_pathspecs.push(validate_git_pathspec(&self.permissions, &cwd, single)?);
        }
        for extra in &args.paths {
            let valid = validate_git_pathspec(&self.permissions, &cwd, extra)?;
            if !raw_pathspecs.contains(&valid) {
                raw_pathspecs.push(valid);
            }
        }
        if matches!(args.mode, GitDiffMode::Range) {
            let _ = validate_git_ref_expr(
                args.base
                    .as_deref()
                    .ok_or("git_diff mode='range' requires 'base'")?,
                "base",
            )?;
            let _ = validate_git_ref_expr(args.head.as_deref().unwrap_or("HEAD"), "head")?;
        }

        let Some(repo_root) = ensure_git_repo(&self.permissions, &cwd).await? else {
            return Ok(serde_json::json!({
                "is_git_repo": false,
                "files": [],
                "diff": "",
                "truncated": false
            })
            .to_string());
        };

        let mut pathspecs = Vec::new();
        for p in &raw_pathspecs {
            pathspecs.push(validate_git_pathspec(&self.permissions, &repo_root, p)?);
        }

        let context_lines = args.context_lines.unwrap_or(3).min(10);
        let max_bytes = args
            .max_bytes
            .unwrap_or(GIT_DEFAULT_DIFF_BYTES)
            .clamp(256, GIT_MAX_DIFF_BYTES);
        let unified_flag = format!("--unified={context_lines}");

        let mut scope_args: Vec<String> = Vec::new();
        match args.mode {
            GitDiffMode::Unstaged => {}
            GitDiffMode::Staged => scope_args.push("--cached".to_string()),
            GitDiffMode::All => scope_args.push("HEAD".to_string()),
            GitDiffMode::Range => {
                let base = validate_git_ref_expr(
                    args.base
                        .as_deref()
                        .ok_or("git_diff mode='range' requires 'base'")?,
                    "base",
                )?;
                let head = validate_git_ref_expr(args.head.as_deref().unwrap_or("HEAD"), "head")?;
                scope_args.push(format!("{base}..{head}"));
            }
        }

        let mut numstat_args = vec![
            "diff".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--numstat".to_string(),
            "-z".to_string(),
            "--no-renames".to_string(),
        ];
        numstat_args.extend(scope_args.clone());
        if !pathspecs.is_empty() {
            numstat_args.push("--".to_string());
            numstat_args.extend(pathspecs.clone());
        }
        let numstat_refs: Vec<&str> = numstat_args.iter().map(String::as_str).collect();
        let numstat_out = run_hardened_git(&cwd, &numstat_refs).await?;
        if !numstat_out.status.success() {
            return Err(format!(
                "git diff --numstat failed: {}",
                String::from_utf8_lossy(&numstat_out.stderr).trim()
            )
            .into());
        }

        let files = parse_numstat(std::str::from_utf8(&numstat_out.stdout)?);
        if files.len() > GIT_MAX_STATUS_LIMIT {
            return Err("Too many changed files. Pass specific paths from a status page.".into());
        }
        for file in &files {
            validate_git_pathspec(&self.permissions, &repo_root, &file.path)?;
        }
        if args.stat_only {
            return Ok(serde_json::json!({
                "is_git_repo": true,
                "files": files,
                "diff": "",
                "truncated": false
            })
            .to_string());
        }

        let mut diff_args = vec![
            "diff".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            unified_flag,
        ];
        diff_args.extend(scope_args);
        if files.is_empty() {
            return Ok(
                serde_json::json!({"is_git_repo":true,"files":[],"diff":"","truncated":false})
                    .to_string(),
            );
        }
        // Bind the patch to exactly the checked paths, even if the tree changes.
        diff_args.push("--no-renames".to_string());
        diff_args.push("--".to_string());
        diff_args.extend(files.iter().map(|f| f.path.clone()));
        let diff_refs: Vec<&str> = diff_args.iter().map(String::as_str).collect();
        let diff_out = run_hardened_git(&repo_root, &diff_refs).await?;
        if !diff_out.status.success() {
            return Err(format!(
                "git diff failed: {}",
                String::from_utf8_lossy(&diff_out.stderr).trim()
            )
            .into());
        }
        let full_diff = String::from_utf8_lossy(&diff_out.stdout);
        let (diff, truncated) = truncate_utf8_bytes(&full_diff, max_bytes);

        Ok(serde_json::json!({
            "is_git_repo": true,
            "files": files,
            "diff": diff,
            "truncated": truncated
        })
        .to_string())
    }
}

fn parse_numstat(output: &str) -> Vec<GitDiffFileStat> {
    let mut files = Vec::new();
    for line in output.split_terminator('\0') {
        let mut parts = line.splitn(3, '\t');
        let (Some(a), Some(r), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let binary = a == "-" || r == "-";
        files.push(GitDiffFileStat {
            path: path.to_string(),
            added: a.parse::<usize>().ok(),
            removed: r.parse::<usize>().ok(),
            binary,
        });
    }
    files
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> (String, bool) {
    if s.len() <= max_bytes {
        return (s.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (format!("{}\n...[diff truncated]", &s[..end]), true)
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct GitLogArgs {
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    rev: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

#[derive(Serialize)]
struct GitLogCommit {
    hash: String,
    short_hash: String,
    author: String,
    authored_at: String,
    subject: String,
}

impl GitReadTool {
    async fn log(
        &self,
        args: GitLogArgs,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let cwd = authorize_git_cwd(
            &self.permissions,
            args.cwd.as_deref(),
            self.name(),
            "git_log",
        )
        .await?;
        let prevalidated_path = match args.path.as_deref() {
            Some(p) => Some(validate_git_pathspec(&self.permissions, &cwd, p)?),
            None => None,
        };
        if let Some(cursor) = args.cursor.as_deref() {
            let _ = validate_git_ref_expr(cursor, "cursor")?;
        } else {
            let _ = validate_git_ref_expr(args.rev.as_deref().unwrap_or("HEAD"), "rev")?;
        }
        let Some(repo_root) = ensure_git_repo(&self.permissions, &cwd).await? else {
            return Ok(serde_json::json!({
                "is_git_repo": false,
                "commits": [],
                "next_cursor": null,
                "truncated": false
            })
            .to_string());
        };
        let limit = args
            .limit
            .unwrap_or(GIT_DEFAULT_LOG_LIMIT)
            .clamp(1, GIT_MAX_LOG_LIMIT);
        let rev = match args.cursor.as_deref() {
            Some(cursor) => {
                let valid = validate_git_ref_expr(cursor, "cursor")?;
                // Check if cursor has a parent; if it's a root commit, history ends cleanly.
                let parent_out =
                    run_hardened_git(&cwd, &["rev-parse", "--verify", &format!("{valid}^")])
                        .await?;
                if !parent_out.status.success() {
                    return Ok(serde_json::json!({
                        "is_git_repo": true,
                        "commits": [],
                        "next_cursor": null,
                        "truncated": false
                    })
                    .to_string());
                }
                format!("{valid}^")
            }
            None => validate_git_ref_expr(args.rev.as_deref().unwrap_or("HEAD"), "rev")?,
        };
        let pathspec = match prevalidated_path.as_deref() {
            Some(p) => Some(validate_git_pathspec(&self.permissions, &repo_root, p)?),
            None => None,
        };
        let max_count_arg = format!("--max-count={}", limit + 1);
        let format_arg = "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e";
        let mut cmd_args = vec![
            "log".to_string(),
            max_count_arg,
            format_arg.to_string(),
            rev,
        ];
        if let Some(path) = pathspec {
            cmd_args.push("--".to_string());
            cmd_args.push(path);
        }
        let refs: Vec<&str> = cmd_args.iter().map(String::as_str).collect();
        let out = run_hardened_git(&cwd, &refs).await?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if stderr.contains("does not have any commits yet") {
                return Ok(serde_json::json!({
                    "is_git_repo": true,
                    "commits": [],
                    "next_cursor": null,
                    "truncated": false
                })
                .to_string());
            }
            return Err(format!("git log failed: {stderr}").into());
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let mut commits: Vec<GitLogCommit> = text
            .split(GIT_LOG_RECORD_SEP)
            .filter_map(|rec| {
                let rec = rec.trim();
                if rec.is_empty() {
                    return None;
                }
                let mut fields = rec.splitn(5, GIT_LOG_FIELD_SEP);
                Some(GitLogCommit {
                    hash: fields.next()?.to_string(),
                    short_hash: fields.next()?.to_string(),
                    author: fields.next()?.to_string(),
                    authored_at: fields.next()?.to_string(),
                    subject: fields.next()?.to_string(),
                })
            })
            .collect();
        let has_more = commits.len() > limit;
        commits.truncate(limit);
        let next_cursor = if has_more {
            commits.last().map(|c| c.hash.clone())
        } else {
            None
        };
        Ok(serde_json::json!({
            "is_git_repo": true,
            "commits": commits,
            "next_cursor": next_cursor,
            "truncated": has_more
        })
        .to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permission::PermissionMode;
    use tempfile::TempDir;

    fn test_broker(root: &Path) -> Arc<PermissionBroker> {
        let config = PermissionConfig {
            mode: PermissionMode::RequestApproval,
            read_only_outside_workspace: false,
            workspace_root: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        broker_from_config(Arc::new(config))
    }

    fn git_sync(dir: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "tester@example.com")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "tester@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "git {:?} failed", args);
    }

    #[tokio::test]
    async fn restricted_git_requires_a_known_read_and_rejects_cross_action_options() {
        let repo = TempDir::new().unwrap();
        let tool = GitReadTool::new_with_permissions(test_broker(repo.path()));
        assert!(!tool.redundant_with_exec("session", None));
        for invalid in [
            r#"{}"#,
            r#"{"action":"commit"}"#,
            r#"{"action":"status","command":"pwd"}"#,
            r#"{"action":"log","mode":"staged"}"#,
        ] {
            assert!(tool.approval_requirement(invalid).is_err());
            assert!(tool.execute(invalid).await.is_err());
        }
    }

    #[tokio::test]
    async fn git_tools_handle_non_repo_and_reject_flag_or_git_internals() {
        let non_repo = TempDir::new().unwrap();
        let status_tool = GitReadTool::new_with_permissions(test_broker(non_repo.path()));
        let res: serde_json::Value =
            serde_json::from_str(&status_tool.execute(r#"{"action":"status"}"#).await.unwrap())
                .unwrap();
        assert_eq!(res["is_git_repo"], false);
        assert_eq!(res["entries"], serde_json::json!([]));

        let diff_tool = GitReadTool::new_with_permissions(test_broker(non_repo.path()));
        let err = diff_tool
            .execute(r#"{"action":"diff","path":"--output=/tmp/evil"}"#)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("invalid git pathspec"), "unexpected: {err}");

        let err2 = diff_tool
            .execute(r#"{"action":"diff","path":".git/config"}"#)
            .await
            .unwrap_err()
            .to_string();
        assert!(err2.contains(".git"), "unexpected: {err2}");
    }

    #[test]
    fn status_page_keeps_only_the_requested_window_and_lookahead() {
        let input = (0..10000)
            .rev()
            .map(|i| format!("? item-{i:05}\0"))
            .collect::<String>();
        let p = parse_porcelain_v2_z(input.as_bytes(), Some("item-09890"), 2);
        assert_eq!(p.total, 10000);
        assert_eq!(
            p.entries.into_keys().collect::<Vec<_>>(),
            ["item-09891", "item-09892", "item-09893"]
        );
    }

    #[tokio::test]
    async fn git_read_does_not_expand_a_subdirectory_grant_or_dump_protected_content() {
        let repo = TempDir::new().unwrap();
        git_sync(repo.path(), &["init", "-q"]);
        let child = repo.path().join("child");
        std::fs::create_dir(&child).unwrap();
        let tool = GitReadTool::new_with_permissions(test_broker(&child));
        assert!(
            tool.execute(r#"{"action":"status"}"#)
                .await
                .unwrap_err()
                .to_string()
                .contains("root is outside")
        );
        let tool = GitReadTool::new_with_permissions(test_broker(repo.path()));
        let private = repo.path().join(".env");
        std::fs::write(&private, "v1").unwrap();
        git_sync(repo.path(), &["add", "-f", ".env"]);
        std::fs::write(&private, "private content").unwrap();
        let err = tool
            .execute(r#"{"action":"diff"}"#)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("protected") && !err.contains("private content"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn git_status_diff_and_log_paginate_and_read_real_repo() {
        let repo = TempDir::new().unwrap();
        git_sync(repo.path(), &["init"]);
        for i in 1..=3 {
            std::fs::write(repo.path().join(format!("file{i}.txt")), format!("v{i}\n")).unwrap();
            git_sync(repo.path(), &["add", "."]);
            git_sync(repo.path(), &["commit", "-m", &format!("commit {i}")]);
        }
        std::fs::write(repo.path().join("file1.txt"), "v1\nchanged\n").unwrap();
        std::fs::write(repo.path().join("untracked_a.txt"), "u1\n").unwrap();
        std::fs::write(repo.path().join("untracked_b.txt"), "u2\n").unwrap();

        let broker = test_broker(repo.path());
        let status_tool = GitReadTool::new_with_permissions(Arc::clone(&broker));
        let p1: serde_json::Value = serde_json::from_str(
            &status_tool
                .execute(r#"{"action":"status","limit":2}"#)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(p1["is_git_repo"], true);
        assert_eq!(p1["total_entries"], 3);
        assert_eq!(p1["entries"].as_array().unwrap().len(), 2);
        assert_eq!(p1["truncated"], true);
        let cursor = p1["next_cursor"].as_str().unwrap();

        let p2: serde_json::Value = serde_json::from_str(
            &status_tool
                .execute(
                    &serde_json::json!({ "action":"status", "cursor": cursor, "limit": 2 })
                        .to_string(),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(p2["entries"].as_array().unwrap().len(), 1);
        assert_eq!(p2["truncated"], false);

        let diff_tool = GitReadTool::new_with_permissions(Arc::clone(&broker));
        let diff_res: serde_json::Value = serde_json::from_str(
            &diff_tool
                .execute(r#"{"action":"diff","path":"file1.txt"}"#)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(diff_res["files"][0]["path"], "file1.txt");
        assert!(diff_res["diff"].as_str().unwrap().contains("+changed"));

        let log_tool = GitReadTool::new_with_permissions(broker);
        let l1: serde_json::Value = serde_json::from_str(
            &log_tool
                .execute(r#"{"action":"log","limit":2}"#)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(l1["commits"].as_array().unwrap().len(), 2);
        assert_eq!(l1["commits"][0]["subject"], "commit 3");
        assert_eq!(l1["truncated"], true);
        let l2: serde_json::Value = serde_json::from_str(
            &log_tool
                .execute(
                    &serde_json::json!({ "action":"log", "cursor": l1["next_cursor"], "limit": 2 })
                        .to_string(),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(l2["commits"].as_array().unwrap().len(), 1);
        assert_eq!(l2["commits"][0]["subject"], "commit 1");
        assert_eq!(l2["truncated"], false);
    }
}
