use super::*;

// ==========================================
// 1. WriteFileTool: production-grade path and permission handling.
// ==========================================
pub struct WriteFileTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
    pub(in crate::tool) bus: Option<Arc<crate::event::InMemoryEventBus>>,
}

impl WriteFileTool {
    pub fn new(config: Arc<PermissionConfig>) -> Self {
        Self {
            permissions: broker_from_config(config),
            bus: None,
        }
    }

    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self {
            permissions,
            bus: None,
        }
    }

    pub fn new_with_bus(
        config: Arc<PermissionConfig>,
        bus: Arc<crate::event::InMemoryEventBus>,
    ) -> Self {
        Self {
            permissions: broker_from_config(config),
            bus: Some(bus),
        }
    }

    pub fn new_with_runtime(
        permissions: Arc<PermissionBroker>,
        bus: Arc<crate::event::InMemoryEventBus>,
    ) -> Self {
        Self {
            permissions,
            bus: Some(bus),
        }
    }
}

impl Default for WriteFileTool {
    fn default() -> Self {
        Self::new(Arc::new(PermissionConfig::default()))
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct WriteFileArgs {
    pub(in crate::tool) path: String,
    pub(in crate::tool) content: String,
    pub(in crate::tool) mode: String,
    pub(in crate::tool) expected_sha256: Option<String>,
    #[serde(default)]
    pub(in crate::tool) approval_scope: ApprovalScope,
}

#[async_trait::async_trait]
impl Tool for WriteFileTool {
    fn name(&self) -> &str {
        "write"
    }

    fn definition(&self) -> ToolDefinition {
        let params_json = serde_json::json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Path of the file to write, for example test.txt"
                },
                "content": {
                    "type": "string",
                    "description": "Text content to write"
                },
                "mode": {
                    "type": "string",
                    "enum": ["create", "overwrite"],
                    "description": "create permits only a new file; overwrite permits only an existing file and requires expected_sha256"
                },
                "expected_sha256": {
                    "type": "string",
                    "description": "Required for overwrite and must equal the SHA-256 from the latest read; mismatch rejects the write"
                },
                "approval_scope": {
                    "type": "string",
                    "enum": ["once", "thread", "objective", "session"],
                    "default": "thread",
                    "description": "Requested lifetime only if this write crosses the permission boundary: once, this Thread, its supervising Objective, or this Session. The reviewer may still grant only once."
                }
            },
            "required": ["path", "content", "mode"]
        });

        ToolDefinition {
            name: "write".to_string(),
            description: "Atomically create or explicitly overwrite a UTF-8 text file. Prefer edit for existing code. overwrite requires expected_sha256 from read to prevent clobbering concurrent changes. Success returns diff/hash and creates a file_change observation.".to_string(),
            parameters: params_json,
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: WriteFileArgs = serde_json::from_str(arguments)?;
        let mut requirement = self
            .permissions
            .approval_requirement_for_path(
                &args.path,
                FilesystemAccess::Write,
                self.name(),
                &args.mode,
            )?
            .1;
        if let Some(requirement) = requirement.as_mut() {
            requirement.requested_scope = args.approval_scope;
        }
        Ok(requirement)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: WriteFileArgs = serde_json::from_str(arguments)?;
        let absolute_path = match self
            .permissions
            .authorize_path(
                &args.path,
                FilesystemAccess::Write,
                self.name(),
                &args.mode,
                approval_context(),
            )
            .await
        {
            Ok(path) => path,
            Err(error) => {
                return Ok(format!(
                    "System error: the permission policy rejected the write path: {error}"
                ))
            }
        };

        let (operation, before_content, before_sha256, before_bytes, permissions) = match args
            .mode
            .as_str()
        {
            "create" => {
                if absolute_path.exists() {
                    return Err(format!(
                        "create refuses to overwrite existing file '{}'; read it first, then use edit or overwrite",
                        args.path
                    )
                    .into());
                }
                ("create", String::new(), None, 0, None)
            }
            "overwrite" => {
                if !absolute_path.exists() {
                    return Err(format!(
                        "overwrite target '{}' does not exist; use mode=create for a new file",
                        args.path
                    )
                    .into());
                }
                let snapshot = read_text_snapshot(&absolute_path)?;
                let expected = args
                    .expected_sha256
                    .as_deref()
                    .ok_or("overwrite requires expected_sha256 from the most recent read")?;
                if expected != snapshot.sha256 {
                    return Err(format!(
                            "File version conflict: '{}' currently has sha256={}, but expected_sha256={}. Read it again before modifying it",
                            args.path, snapshot.sha256, expected
                        )
                        .into());
                }
                (
                    "overwrite",
                    snapshot.content,
                    Some(snapshot.sha256),
                    snapshot.bytes,
                    Some(snapshot.permissions),
                )
            }
            other => {
                return Err(format!(
                    "write.mode supports only create or overwrite; received '{other}'"
                )
                .into())
            }
        };

        atomic_write_text(&absolute_path, &args.content, permissions)?;
        let after_sha256 = sha256_hex(args.content.as_bytes());
        let diff = replacement_diff(
            &args.path,
            &[(
                1,
                diff_line_count(&before_content),
                1,
                before_content,
                args.content.clone(),
            )],
        );
        publish_file_change(
            self.bus.as_ref(),
            FileChangeRecord {
                path: &args.path,
                operation,
                before_sha256: before_sha256.as_deref(),
                after_sha256: &after_sha256,
                bytes_before: before_bytes,
                bytes_after: args.content.len(),
                diff: &diff,
            },
        )
        .await?;
        Ok(format!(
            "File write succeeded: operation={} path={} bytes={} sha256={}\n{}",
            operation,
            args.path,
            args.content.len(),
            after_sha256,
            bounded_text(&diff, 8_000)
        ))
    }
}

// ==========================================
// 2. ReadFileTool: production-grade path and permission handling.
// ==========================================
pub struct ReadFileTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
    pub(in crate::tool) max_model_input_attachment_bytes: usize,
}

impl ReadFileTool {
    pub fn new(config: Arc<PermissionConfig>) -> Self {
        Self {
            permissions: broker_from_config(config),
            max_model_input_attachment_bytes: crate::config::ModelInputConfig::default()
                .max_artifact_bytes,
        }
    }

    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self::new_with_permissions_and_limit(
            permissions,
            crate::config::ModelInputConfig::default().max_artifact_bytes,
        )
    }

    pub fn new_with_permissions_and_limit(
        permissions: Arc<PermissionBroker>,
        max_model_input_attachment_bytes: usize,
    ) -> Self {
        Self {
            permissions,
            max_model_input_attachment_bytes: max_model_input_attachment_bytes.max(1),
        }
    }
}

impl Default for ReadFileTool {
    fn default() -> Self {
        Self::new(Arc::new(PermissionConfig::default()))
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct ReadFileArgs {
    pub(in crate::tool) path: String,
    pub(in crate::tool) offset: Option<usize>,
    pub(in crate::tool) limit: Option<usize>,
    pub(in crate::tool) expected_sha256: Option<String>,
    pub(in crate::tool) start_line: Option<usize>,
    pub(in crate::tool) end_line: Option<usize>,
    pub(in crate::tool) query: Option<String>,
    pub(in crate::tool) context_lines: Option<usize>,
    pub(in crate::tool) max_matches: Option<usize>,
    #[serde(default)]
    pub(in crate::tool) approval_scope: ApprovalScope,
}

pub(in crate::tool) const READ_TEXT_DEFAULT_CHARS: usize = 8_000;
pub(in crate::tool) const READ_TEXT_MAX_CHARS: usize = 12_000;

pub(in crate::tool) fn read_text_page(
    content: &str,
    args: &ReadFileArgs,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let offset = args.offset.unwrap_or(0);
    let limit = args.limit.unwrap_or(READ_TEXT_DEFAULT_CHARS);
    if limit == 0 || limit > READ_TEXT_MAX_CHARS {
        return Err(format!("read.limit must be between 1 and {READ_TEXT_MAX_CHARS}").into());
    }
    let total = content.chars().count();
    if offset > total {
        return Err(
            format!("read.offset={offset} exceeds the selected text's {total} characters").into(),
        );
    }
    let page = content.chars().skip(offset).take(limit).collect::<String>();
    let shown = page.chars().count();
    let end = offset + shown;
    let next = if end < total {
        end.to_string()
    } else {
        "null".into()
    };
    Ok(format!(
        "[offset={offset}, shown_chars={shown}, total_chars={total}, next_offset={next}, complete={}]\n{page}",
        end == total,
    ))
}

#[async_trait::async_trait]
impl Tool for ReadFileTool {
    fn name(&self) -> &str {
        "read"
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn max_model_input_attachment_bytes(&self) -> Option<usize> {
        Some(self.max_model_input_attachment_bytes)
    }

    fn definition(&self) -> ToolDefinition {
        let params_json = serde_json::json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Path of the file to read, for example test.txt"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Unicode-character offset into the selected text; default 0. Continue with the returned next_offset and the same line/query selectors."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": READ_TEXT_MAX_CHARS,
                    "default": READ_TEXT_DEFAULT_CHARS,
                    "description": "Maximum Unicode characters in a text page, including line/query formatting. Every text read is bounded, even a single long line or a large explicit range."
                },
                "expected_sha256": {
                    "type": "string",
                    "description": "SHA-256 from a previous page. Supply on continuation to reject a changed file instead of mixing versions."
                },
                "start_line": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Optional 1-based start line; combine with end_line for an exact range"
                },
                "end_line": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Optional 1-based inclusive end line"
                },
                "query": {
                    "type": "string",
                    "description": "Optional case-insensitive literal query returning line-numbered matching context. Very long matching lines show an explicitly marked excerpt around the first match with character columns; read that line range separately to page through the complete line."
                },
                "context_lines": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 20,
                    "description": "Context lines before and after each query match; default 3"
                },
                "max_matches": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "description": "Maximum query matches to show; default 20"
                },
                "approval_scope": {
                    "type": "string",
                    "enum": ["once", "thread", "objective", "session"],
                    "default": "thread",
                    "description": "Requested lifetime only if this read crosses the configured permission boundary."
                }
            },
            "required": ["path"]
        });

        ToolDefinition {
            name: "read".to_string(),
            description: "Explicitly read a file from the current Execution Target. Attaching a file to a message only registers its metadata; use its workspace_path here when its contents are needed. UTF-8 text always returns a bounded page (default 8000, maximum 12000 Unicode characters), byte count, SHA-256, and next_offset. Continue with offset and expected_sha256, or narrow evidence with query/start_line/end_line; selectors never bypass the page bound. JPEG, PNG, GIF, and WebP return a model-visible image only after this explicit read; do not pass text selectors or pagination for images."
                .to_string(),
            parameters: params_json,
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: ReadFileArgs = serde_json::from_str(arguments)?;
        let mut requirement = self
            .permissions
            .approval_requirement_for_path(&args.path, FilesystemAccess::Read, self.name(), "read")?
            .1;
        if let Some(requirement) = requirement.as_mut() {
            requirement.requested_scope = args.approval_scope;
        }
        Ok(requirement)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        self.execute_result(arguments)
            .await?
            .encode_transport()
            .map_err(Into::into)
    }

    async fn execute_result(
        &self,
        arguments: &str,
    ) -> Result<Box<ToolExecutionResult>, Box<dyn std::error::Error + Send + Sync>> {
        let args: ReadFileArgs = serde_json::from_str(arguments)?;
        let absolute_path = match self
            .permissions
            .authorize_path(
                &args.path,
                FilesystemAccess::Read,
                self.name(),
                "read",
                approval_context(),
            )
            .await
        {
            Ok(path) => path,
            Err(e) => {
                return Ok(ToolExecutionResult::text(format!(
                    "System error: the permission policy rejected the read path: {e}"
                )))
            }
        };

        if !absolute_path.exists() {
            return Ok(ToolExecutionResult::text(format!(
                "System error: read failed because file path '{}' does not exist; verify the path.",
                args.path
            )));
        }

        // Sniff a bounded header before allocating the whole file. The exact
        // byte check below remains authoritative if the file changes between
        // metadata and read, but an obviously oversized image must not first
        // consume unbounded memory merely so Runtime can reject it.
        if let Ok(metadata) = tokio::fs::metadata(&absolute_path).await {
            if usize::try_from(metadata.len()).unwrap_or(usize::MAX)
                > self.max_model_input_attachment_bytes
            {
                use tokio::io::AsyncReadExt as _;
                if let Ok(mut file) = tokio::fs::File::open(&absolute_path).await {
                    let mut header = [0_u8; 12];
                    let bytes_read = file.read(&mut header).await.unwrap_or_default();
                    if supported_image_media_type(&header[..bytes_read]).is_some() {
                        return Err(format!(
                            "Image '{}' is {} bytes, exceeding the current per-file model-input limit of {} bytes",
                            args.path,
                            metadata.len(),
                            self.max_model_input_attachment_bytes,
                        )
                        .into());
                    }
                }
            }
        }

        let data = match tokio::fs::read(&absolute_path).await {
            Ok(data) => data,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                return Ok(ToolExecutionResult::text(format!(
                    "System error: permission denied while reading file '{}'; check the operating-system permissions or use a readable path.",
                    absolute_path.display()
                )))
            }
            Err(error) => {
                return Ok(ToolExecutionResult::text(format!(
                    "System error: failed to read file '{}': {:?}",
                    absolute_path.display(),
                    error
                )))
            }
        };
        let sha256 = sha256_hex(&data);
        if let Some(expected) = args.expected_sha256.as_deref() {
            if expected != sha256 {
                return Err(format!(
                    "read version conflict: expected_sha256={expected}, actual_sha256={sha256}; the file changed, restart from offset 0 after inspecting the current version"
                )
                .into());
            }
        }
        if let Some(media_type) = supported_image_media_type(&data) {
            if args.offset.is_some()
                || args.limit.is_some()
                || args.start_line.is_some()
                || args.end_line.is_some()
                || args.query.is_some()
                || args.context_lines.is_some()
                || args.max_matches.is_some()
            {
                return Err("Image reads cannot use offset, limit, start_line, end_line, query, context_lines, or max_matches; pass only path (and optionally expected_sha256)".into());
            }
            if data.len() > self.max_model_input_attachment_bytes {
                return Err(format!(
                    "Image '{}' is {} bytes, exceeding the current per-file model-input limit of {} bytes",
                    args.path,
                    data.len(),
                    self.max_model_input_attachment_bytes,
                )
                .into());
            }
            let name = absolute_path
                .file_name()
                .and_then(|value| value.to_str())
                .filter(|value| !value.is_empty())
                .unwrap_or("image")
                .to_string();
            let text = serde_json::json!({
                "kind": "model_visible_artifact",
                "status": "loaded",
                "path": args.path,
                "name": name.clone(),
                "media_type": media_type,
                "size_bytes": data.len(),
                "sha256": sha256,
            })
            .to_string();
            return Ok(ToolExecutionResult::with_attachments(
                text,
                vec![ModelAttachment {
                    name,
                    media_type: media_type.to_string(),
                    data_base64: base64::engine::general_purpose::STANDARD.encode(data),
                }],
            ));
        }

        let content = String::from_utf8(data).map_err(|_| {
            format!(
                "file '{}' is neither UTF-8 text nor a supported JPEG, PNG, GIF, or WebP image",
                args.path
            )
        })?;
        let header = format!(
            "[path={}, bytes={}, sha256={}]\n",
            args.path,
            content.len(),
            sha256
        );
        let selected =
            if args.query.is_none() && args.start_line.is_none() && args.end_line.is_none() {
                content
            } else {
                select_file_lines(&content, &args)?
            };
        Ok(ToolExecutionResult::text(format!(
            "{}{}",
            header,
            read_text_page(&selected, &args)?
        )))
    }
}

pub(in crate::tool) fn supported_image_media_type(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if data.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub(in crate::tool) fn select_file_lines(
    content: &str,
    args: &ReadFileArgs,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let lines = content.lines().collect::<Vec<_>>();
    let total = lines.len();
    let start = args.start_line.unwrap_or(1);
    let end = args.end_line.unwrap_or(total).min(total);
    if start == 0 || (total > 0 && start > total) || end < start {
        return Err(format!(
            "invalid line range: start_line={}, end_line={}, file has {} lines",
            start, end, total
        )
        .into());
    }

    let mut selected = BTreeSet::new();
    let mut match_count = 0usize;
    let mut shown_matches = 0usize;
    if let Some(query) = args.query.as_deref() {
        let query = query.trim();
        if query.is_empty() {
            return Err("query must not be empty".into());
        }
        let needle = query.to_lowercase();
        let context = args.context_lines.unwrap_or(3).min(20);
        let max_matches = args.max_matches.unwrap_or(20).clamp(1, 100);
        for line_number in start..=end {
            if lines[line_number - 1].to_lowercase().contains(&needle) {
                match_count += 1;
                if shown_matches < max_matches {
                    shown_matches += 1;
                    let context_start = line_number.saturating_sub(context).max(start);
                    let context_end = line_number.saturating_add(context).min(end);
                    selected.extend(context_start..=context_end);
                }
            }
        }
    } else if total > 0 {
        selected.extend(start..=end);
    }

    let mut output = if let Some(query) = args.query.as_deref() {
        format!(
            "[query={query:?}, matches={match_count}, shown={shown_matches}, lines={start}..{end}, total-lines={total}]\n"
        )
    } else {
        format!("[lines={start}..{end}, total-lines={total}]\n")
    };
    for line_number in selected {
        let line = lines[line_number - 1];
        let excerpt = args
            .query
            .as_deref()
            .map(|query| query_line_excerpt(line, query));
        output.push_str(&format!(
            "{:>6} | {}\n",
            line_number,
            excerpt.as_deref().unwrap_or(line)
        ));
    }
    Ok(output)
}

/// A single unbroken book line must not hide a late search hit behind its
/// first page. Query excerpts are explicitly partial; complete line reads
/// keep the ordinary exact paging contract.
pub(in crate::tool) fn query_line_excerpt(line: &str, query: &str) -> String {
    const EXCERPT_CHARS: usize = READ_TEXT_DEFAULT_CHARS / 2;
    let total = line.chars().count();
    if total <= EXCERPT_CHARS {
        return line.to_string();
    }
    let needle = query.trim().to_lowercase();
    let folded = line.to_lowercase();
    let match_character = folded
        .find(&needle)
        .map(|byte| {
            let mut folded_bytes = 0;
            for (index, character) in line.chars().enumerate() {
                let next =
                    folded_bytes + character.to_lowercase().map(char::len_utf8).sum::<usize>();
                if next > byte {
                    return index;
                }
                folded_bytes = next;
            }
            total
        })
        .unwrap_or(0);
    let start = match_character.saturating_sub(EXCERPT_CHARS / 4);
    let excerpt = line
        .chars()
        .skip(start)
        .take(EXCERPT_CHARS)
        .collect::<String>();
    let end = start + excerpt.chars().count();
    format!(
        "[columns={}..{}, total_chars={total}, excerpt=true] {excerpt}",
        start + 1,
        end
    )
}

// ==========================================
// 3. EditFileTool: precise local edits with version preconditions.
// ==========================================
pub struct EditFileTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
    pub(in crate::tool) bus: Option<Arc<crate::event::InMemoryEventBus>>,
}

impl EditFileTool {
    pub fn new(config: Arc<PermissionConfig>) -> Self {
        Self {
            permissions: broker_from_config(config),
            bus: None,
        }
    }

    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self {
            permissions,
            bus: None,
        }
    }

    pub fn new_with_bus(
        config: Arc<PermissionConfig>,
        bus: Arc<crate::event::InMemoryEventBus>,
    ) -> Self {
        Self {
            permissions: broker_from_config(config),
            bus: Some(bus),
        }
    }

    pub fn new_with_runtime(
        permissions: Arc<PermissionBroker>,
        bus: Arc<crate::event::InMemoryEventBus>,
    ) -> Self {
        Self {
            permissions,
            bus: Some(bus),
        }
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct ExactEdit {
    pub(in crate::tool) old_text: String,
    pub(in crate::tool) new_text: String,
    #[serde(default)]
    pub(in crate::tool) replace_all: bool,
}

#[derive(Deserialize)]
pub(in crate::tool) struct EditFileArgs {
    pub(in crate::tool) path: String,
    pub(in crate::tool) expected_sha256: String,
    pub(in crate::tool) edits: Vec<ExactEdit>,
    #[serde(default)]
    pub(in crate::tool) approval_scope: ApprovalScope,
}

pub(in crate::tool) struct PlannedReplacement {
    pub(in crate::tool) start: usize,
    pub(in crate::tool) end: usize,
    pub(in crate::tool) old_text: String,
    pub(in crate::tool) new_text: String,
}

#[async_trait::async_trait]
impl Tool for EditFileTool {
    fn name(&self) -> &str {
        "edit"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "edit".to_string(),
            description: "Perform exact text replacements in a previously read UTF-8 file under a SHA-256 version precondition. By default old_text must match exactly once; set replace_all=true explicitly to replace every match. All edits are validated before one atomic commit. Success returns diff/hash and creates a file_change observation.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Existing text file in the workspace" },
                    "expected_sha256": { "type": "string", "description": "Complete SHA-256 returned by the latest read" },
                    "edits": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "properties": {
                                "old_text": { "type": "string", "minLength": 1, "description": "Text that must occur exactly in the original file" },
                                "new_text": { "type": "string", "description": "Replacement text; an empty string deletes the match" },
                                "replace_all": { "type": "boolean", "default": false, "description": "When false old_text must be unique; when true replace every match" }
                            },
                            "required": ["old_text", "new_text"]
                        }
                    },
                    "approval_scope": {
                        "type": "string",
                        "enum": ["once", "thread", "objective", "session"],
                        "default": "thread",
                        "description": "Requested lifetime only if this edit crosses the permission boundary."
                    }
                },
                "required": ["path", "expected_sha256", "edits"]
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: EditFileArgs = serde_json::from_str(arguments)?;
        let mut requirement = self
            .permissions
            .approval_requirement_for_path(
                &args.path,
                FilesystemAccess::Write,
                self.name(),
                "edit",
            )?
            .1;
        if let Some(requirement) = requirement.as_mut() {
            requirement.requested_scope = args.approval_scope;
        }
        Ok(requirement)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: EditFileArgs = serde_json::from_str(arguments)?;
        if args.edits.is_empty() {
            return Err("edit.edits requires at least one item".into());
        }
        let absolute_path = self
            .permissions
            .authorize_path(
                &args.path,
                FilesystemAccess::Write,
                self.name(),
                "edit",
                approval_context(),
            )
            .await?;
        let snapshot = read_text_snapshot(&absolute_path)?;
        if snapshot.sha256 != args.expected_sha256 {
            return Err(format!(
                "file version conflict: '{}' currently has sha256={}, expected_sha256={}. Read it again before editing",
                args.path, snapshot.sha256, args.expected_sha256
            )
            .into());
        }

        let mut replacements = Vec::new();
        for (index, edit) in args.edits.iter().enumerate() {
            if edit.old_text.is_empty() {
                return Err(format!("edit.edits[{index}].old_text must not be empty").into());
            }
            let matches = snapshot
                .content
                .match_indices(&edit.old_text)
                .map(|(start, _)| start)
                .collect::<Vec<_>>();
            if matches.is_empty() {
                return Err(format!(
                    "edit.edits[{index}].old_text has no exact match in '{}'; read the file again and include more context",
                    args.path
                )
                .into());
            }
            if !edit.replace_all && matches.len() != 1 {
                return Err(format!(
                    "edit.edits[{index}].old_text matches {} times; edits require a unique match by default. Include more context in old_text or explicitly set replace_all=true",
                    matches.len()
                )
                .into());
            }
            for start in matches
                .into_iter()
                .take(if edit.replace_all { usize::MAX } else { 1 })
            {
                replacements.push(PlannedReplacement {
                    start,
                    end: start + edit.old_text.len(),
                    old_text: edit.old_text.clone(),
                    new_text: edit.new_text.clone(),
                });
            }
        }
        replacements.sort_by_key(|replacement| replacement.start);
        for pair in replacements.windows(2) {
            if pair[0].end > pair[1].start {
                return Err("Two replacement ranges in edit overlap; merge them into one larger exact replacement".into());
            }
        }

        let mut updated = String::with_capacity(snapshot.content.len());
        let mut cursor = 0usize;
        let mut line_delta = 0isize;
        let mut hunks = Vec::new();
        for replacement in &replacements {
            updated.push_str(&snapshot.content[cursor..replacement.start]);
            updated.push_str(&replacement.new_text);
            let old_start = snapshot.content[..replacement.start]
                .bytes()
                .filter(|byte| *byte == b'\n')
                .count()
                + 1;
            let new_start = old_start.saturating_add_signed(line_delta);
            let old_count = diff_line_count(&replacement.old_text);
            let new_count = diff_line_count(&replacement.new_text);
            hunks.push((
                old_start,
                old_count,
                new_start,
                replacement.old_text.clone(),
                replacement.new_text.clone(),
            ));
            line_delta += new_count as isize - old_count as isize;
            cursor = replacement.end;
        }
        updated.push_str(&snapshot.content[cursor..]);
        if updated == snapshot.content {
            return Err("edit produced no content change".into());
        }

        atomic_write_text(&absolute_path, &updated, Some(snapshot.permissions.clone()))?;
        let after_sha256 = sha256_hex(updated.as_bytes());
        let diff = replacement_diff(&args.path, &hunks);
        publish_file_change(
            self.bus.as_ref(),
            FileChangeRecord {
                path: &args.path,
                operation: "edit",
                before_sha256: Some(&snapshot.sha256),
                after_sha256: &after_sha256,
                bytes_before: snapshot.bytes,
                bytes_after: updated.len(),
                diff: &diff,
            },
        )
        .await?;
        Ok(format!(
            "File edit succeeded: path={} replacements={} bytes={} sha256={}\n{}",
            args.path,
            replacements.len(),
            updated.len(),
            after_sha256,
            bounded_text(&diff, 8_000)
        ))
    }
}

// ==========================================
// 4. ListFilesTool / SearchTool: structured code discovery.
// ==========================================
pub struct ListFilesTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
}

impl ListFilesTool {
    pub fn new(config: Arc<PermissionConfig>) -> Self {
        Self {
            permissions: broker_from_config(config),
        }
    }

    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct ListFilesArgs {
    #[serde(default = "default_dot")]
    pub(in crate::tool) path: String,
    #[serde(default = "default_all_glob")]
    pub(in crate::tool) glob: String,
    #[serde(default = "default_list_limit")]
    pub(in crate::tool) max_results: usize,
    #[serde(default)]
    pub(in crate::tool) include_hidden: bool,
    #[serde(default)]
    pub(in crate::tool) include_directories: bool,
    #[serde(default)]
    pub(in crate::tool) approval_scope: ApprovalScope,
}

pub(in crate::tool) fn default_dot() -> String {
    ".".to_string()
}

pub(in crate::tool) fn default_all_glob() -> String {
    "**/*".to_string()
}

pub(in crate::tool) fn default_list_limit() -> usize {
    500
}

pub(in crate::tool) fn is_hidden_relative(path: &Path) -> bool {
    path.components().any(|component| {
        component
            .as_os_str()
            .to_str()
            .is_some_and(|part| part.starts_with('.') && part != ".")
    })
}

pub(in crate::tool) fn matches_glob(pattern: &Pattern, pattern_text: &str, relative: &str) -> bool {
    pattern.matches(relative)
        || pattern_text
            .strip_prefix("**/")
            .and_then(|tail| Pattern::new(tail).ok())
            .is_some_and(|tail| tail.matches(relative))
}

pub(in crate::tool) fn candidate_allowed(
    candidate: &Path,
    profile: &PermissionProfile,
    access: FilesystemAccess,
) -> bool {
    profile.path_allowed(candidate, access)
}

pub(in crate::tool) fn discovery_entries<'a>(
    root: &'a Path,
    include_hidden: bool,
    profile: &'a PermissionProfile,
) -> impl Iterator<Item = walkdir::DirEntry> + 'a {
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(move |entry| {
            entry.path() == root
                || ((include_hidden
                    || !is_hidden_relative(
                        entry.path().strip_prefix(root).unwrap_or(entry.path()),
                    ))
                    && candidate_allowed(entry.path(), profile, FilesystemAccess::Read))
        })
        .filter_map(Result::ok)
        .filter(move |entry| entry.path() != root)
        .take(MAX_DISCOVERY_VISITS.saturating_add(1))
}

#[async_trait::async_trait]
impl Tool for ListFilesTool {
    fn name(&self) -> &str {
        "list_files"
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "list_files".to_string(),
            description: "Recursively discover files inside directories allowed by the current Permission Profile. Supports glob, result limits, hidden-file control, and a fixed traversal ceiling; truncated=true means either ceiling was reached. Use for code navigation instead of uncontrolled exec/ls/find output.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "default": ".", "description": "Search root directory" },
                    "glob": { "type": "string", "default": "**/*", "description": "Glob relative to path, for example **/*.rs" },
                    "max_results": { "type": "integer", "minimum": 1, "maximum": 2000, "default": 500 },
                    "include_hidden": { "type": "boolean", "default": false },
                    "include_directories": { "type": "boolean", "default": false },
                    "approval_scope": {
                        "type": "string",
                        "enum": ["once", "thread", "objective", "session"],
                        "default": "thread",
                        "description": "Requested lifetime only if discovery crosses the configured permission boundary."
                    }
                }
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: ListFilesArgs = serde_json::from_str(arguments)?;
        let mut requirement = self
            .permissions
            .approval_requirement_for_path(&args.path, FilesystemAccess::Read, self.name(), "list")?
            .1;
        if let Some(requirement) = requirement.as_mut() {
            requirement.requested_scope = args.approval_scope;
        }
        Ok(requirement)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: ListFilesArgs = serde_json::from_str(arguments)?;
        let root = self
            .permissions
            .authorize_path(
                &args.path,
                FilesystemAccess::Read,
                self.name(),
                "list",
                approval_context(),
            )
            .await?;
        if !root.is_dir() {
            return Err(format!("list_files.path '{}' is not a directory", args.path).into());
        }
        let pattern = Pattern::new(&args.glob)
            .map_err(|error| format!("Invalid glob '{}': {}", args.glob, error))?;
        let limit = args.max_results.clamp(1, 2_000);
        let mut matches = Vec::new();
        let mut truncated = false;
        let mut visited = 0usize;
        for entry in discovery_entries(
            &root,
            args.include_hidden,
            self.permissions.profile().as_ref(),
        ) {
            if visited == MAX_DISCOVERY_VISITS {
                truncated = true;
                break;
            }
            visited += 1;
            if !args.include_directories && !entry.file_type().is_file() {
                continue;
            }
            let relative = entry.path().strip_prefix(&root).unwrap_or(entry.path());
            let relative_text = relative.to_string_lossy().replace('\\', "/");
            if !matches_glob(&pattern, &args.glob, &relative_text) {
                continue;
            }
            if matches.len() == limit {
                truncated = true;
                break;
            }
            let kind = if entry.file_type().is_dir() {
                "dir"
            } else {
                "file"
            };
            let bytes = entry.metadata().ok().map(|metadata| metadata.len());
            matches.push(serde_json::json!({
                "path": relative_text,
                "kind": kind,
                "bytes": bytes,
            }));
        }
        Ok(serde_json::to_string_pretty(&serde_json::json!({
            "root": args.path,
            "glob": args.glob,
            "count": matches.len(),
            "visited": visited,
            "truncated": truncated,
            "entries": matches,
        }))?)
    }
}

pub struct SearchTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
}

impl SearchTool {
    pub fn new(config: Arc<PermissionConfig>) -> Self {
        Self {
            permissions: broker_from_config(config),
        }
    }

    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct SearchArgs {
    pub(in crate::tool) query: String,
    pub(in crate::tool) paths: Vec<String>,
    #[serde(default = "default_all_glob")]
    pub(in crate::tool) glob: String,
    #[serde(default = "default_search_limit")]
    pub(in crate::tool) max_matches: usize,
    #[serde(default = "default_search_context")]
    pub(in crate::tool) context_lines: usize,
    #[serde(default)]
    pub(in crate::tool) case_sensitive: bool,
    #[serde(default)]
    pub(in crate::tool) include_hidden: bool,
    #[serde(default)]
    pub(in crate::tool) approval_scope: ApprovalScope,
}

pub(in crate::tool) fn default_search_limit() -> usize {
    100
}

pub(in crate::tool) fn default_search_context() -> usize {
    2
}

pub(in crate::tool) const MAX_DISCOVERY_VISITS: usize = 20_000;
pub(in crate::tool) const MAX_SEARCH_BYTES: u64 = 64 * 1024 * 1024;

#[async_trait::async_trait]
impl Tool for SearchTool {
    fn name(&self) -> &str {
        "search"
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "search".to_string(),
            description: "Run a size- and traversal-bounded literal text search over UTF-8 source files inside directories allowed by the current Permission Profile. Returns paths, line numbers, context, and truncated=true when a bound is reached. Use for code location instead of exec/rg/grep.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "minLength": 1, "description": "Literal search text, not a regular expression" },
                    "paths": { "type": "array", "minItems": 1, "items": { "type": "string" }, "description": "List of files or directories" },
                    "glob": { "type": "string", "default": "**/*", "description": "File filter within directories, for example **/*.rs" },
                    "max_matches": { "type": "integer", "minimum": 1, "maximum": 1000, "default": 100 },
                    "context_lines": { "type": "integer", "minimum": 0, "maximum": 20, "default": 2 },
                    "case_sensitive": { "type": "boolean", "default": false },
                    "include_hidden": { "type": "boolean", "default": false },
                    "approval_scope": {
                        "type": "string",
                        "enum": ["once", "thread", "objective", "session"],
                        "default": "thread",
                        "description": "Requested lifetime only if search crosses the configured permission boundary."
                    }
                },
                "required": ["query", "paths"]
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: SearchArgs = serde_json::from_str(arguments)?;
        if args.paths.is_empty() {
            return Err("search.paths requires at least one path".into());
        }
        let mut requested = CapabilityDelta::default();
        let mut targets = Vec::new();
        for input in &args.paths {
            if let Some(requirement) = self
                .permissions
                .approval_requirement_for_path(
                    input,
                    FilesystemAccess::Read,
                    self.name(),
                    "search",
                )?
                .1
            {
                for root in requirement.requested.read_roots {
                    if !requested.read_roots.contains(&root) {
                        requested.read_roots.push(root);
                    }
                }
                if let ApprovalAction::ToolOperation {
                    target: Some(target),
                    ..
                } = requirement.action
                {
                    targets.push(target);
                }
            }
        }
        let mut requirement = self.permissions.approval_requirement_for_delta(
            ApprovalAction::ToolOperation {
                tool: self.name().to_string(),
                operation: "search".to_string(),
                target: None,
            },
            requested,
            format!(
                "the search tool requires access to a path outside its boundary: {}",
                targets
                    .iter()
                    .map(|path| path.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )?;
        if let Some(requirement) = requirement.as_mut() {
            requirement.requested_scope = args.approval_scope;
        }
        Ok(requirement)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: SearchArgs = serde_json::from_str(arguments)?;
        if args.query.trim().is_empty() {
            return Err("search.query must not be empty".into());
        }
        if args.paths.is_empty() {
            return Err("search.paths requires at least one path".into());
        }
        let pattern = Pattern::new(&args.glob)
            .map_err(|error| format!("Invalid glob '{}': {}", args.glob, error))?;
        let limit = args.max_matches.clamp(1, 1_000);
        let context_lines = args.context_lines.min(20);
        let needle = if args.case_sensitive {
            args.query.clone()
        } else {
            args.query.to_lowercase()
        };
        let mut results = Vec::new();
        let mut truncated = false;
        let mut visited = 0usize;
        let mut scanned_bytes = 0_u64;

        'paths: for input in &args.paths {
            if visited == MAX_DISCOVERY_VISITS {
                truncated = true;
                break;
            }
            let resolved = self
                .permissions
                .authorize_path(
                    input,
                    FilesystemAccess::Read,
                    self.name(),
                    "search",
                    approval_context(),
                )
                .await?;
            let mut discovery_truncated = false;
            let candidates = if resolved.is_file() {
                visited = visited.saturating_add(1);
                vec![(
                    resolved.clone(),
                    PathBuf::from(resolved.file_name().unwrap_or_default()),
                )]
            } else if resolved.is_dir() {
                let remaining = MAX_DISCOVERY_VISITS.saturating_sub(visited);
                let mut entries = discovery_entries(
                    &resolved,
                    args.include_hidden,
                    self.permissions.profile().as_ref(),
                )
                .take(remaining.saturating_add(1))
                .collect::<Vec<_>>();
                if entries.len() > remaining {
                    entries.pop();
                    discovery_truncated = true;
                }
                visited = visited.saturating_add(entries.len());
                entries
                    .into_iter()
                    .filter(|entry| entry.file_type().is_file())
                    .map(|entry| {
                        let relative = entry
                            .path()
                            .strip_prefix(&resolved)
                            .unwrap_or(entry.path())
                            .to_path_buf();
                        (entry.into_path(), relative)
                    })
                    .collect::<Vec<_>>()
            } else {
                return Err(format!("Search path '{}' does not exist", input).into());
            };

            for (path, relative) in candidates {
                let relative_text = relative.to_string_lossy().replace('\\', "/");
                if !matches_glob(&pattern, &args.glob, &relative_text) {
                    continue;
                }
                let metadata = match std::fs::metadata(&path) {
                    Ok(metadata) if metadata.len() <= 2 * 1024 * 1024 => metadata,
                    _ => continue,
                };
                if scanned_bytes.saturating_add(metadata.len()) > MAX_SEARCH_BYTES {
                    truncated = true;
                    break 'paths;
                }
                scanned_bytes = scanned_bytes.saturating_add(metadata.len());
                let content = match std::fs::read_to_string(&path) {
                    Ok(content) => content,
                    Err(_) => continue,
                };
                let lines = content.lines().collect::<Vec<_>>();
                for (index, line) in lines.iter().enumerate() {
                    let haystack = if args.case_sensitive {
                        (*line).to_string()
                    } else {
                        line.to_lowercase()
                    };
                    if !haystack.contains(&needle) {
                        continue;
                    }
                    if results.len() == limit {
                        truncated = true;
                        break 'paths;
                    }
                    let line_number = index + 1;
                    let start = line_number.saturating_sub(context_lines).max(1);
                    let end = line_number.saturating_add(context_lines).min(lines.len());
                    let context = (start..=end)
                        .map(|number| {
                            serde_json::json!({
                                "line": number,
                                "text": lines[number - 1],
                            })
                        })
                        .collect::<Vec<_>>();
                    results.push(serde_json::json!({
                        "path": if resolved.is_file() { input.clone() } else { format!("{}/{}", input.trim_end_matches('/'), relative_text) },
                        "line": line_number,
                        "context": context,
                    }));
                }
            }
            if discovery_truncated {
                truncated = true;
                break 'paths;
            }
        }
        Ok(serde_json::to_string_pretty(&serde_json::json!({
            "query": args.query,
            "count": results.len(),
            "visited": visited,
            "scanned_bytes": scanned_bytes,
            "truncated": truncated,
            "matches": results,
        }))?)
    }
}
