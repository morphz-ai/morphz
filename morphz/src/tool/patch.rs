use super::*;
use crate::tool::core::{
    mark_physical_side_effect, Tool, ToolExecutionClass, ToolExecutionRouting,
};
use std::collections::HashSet;

const MAX_PATCH_OPERATIONS: usize = 64;
const MAX_PATCH_FILE_BYTES: usize = 4 * 1024 * 1024;
const MAX_PATCH_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAX_PATCH_DIFF_CHARS: usize = 16_000;

/// Applies structured multi-file create/update/delete/rename operations atomically
/// with pre-flight permission aggregation, SHA-256 optimistic concurrency,
/// symlink rejection, and best-effort rollback on partial failure.
pub struct ApplyPatchTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
    pub(in crate::tool) bus: Option<Arc<crate::event::InMemoryEventBus>>,
}

type ResolvedPatchTargets = (HashMap<String, PathBuf>, Option<ApprovalRequirement>);

impl ApplyPatchTool {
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

    pub fn new_with_runtime(
        permissions: Arc<PermissionBroker>,
        bus: Arc<crate::event::InMemoryEventBus>,
    ) -> Self {
        Self {
            permissions,
            bus: Some(bus),
        }
    }

    fn plan_permissions(
        &self,
        args: &ApplyPatchArgs,
    ) -> Result<ResolvedPatchTargets, Box<dyn std::error::Error + Send + Sync>> {
        if args.operations.is_empty() || args.operations.len() > MAX_PATCH_OPERATIONS {
            return Err(format!(
                "apply_patch.operations requires between 1 and {MAX_PATCH_OPERATIONS} items"
            )
            .into());
        }
        let mut raw_paths = Vec::new();
        for op in &args.operations {
            match op {
                PatchOperation::Create { path, .. }
                | PatchOperation::Update { path, .. }
                | PatchOperation::Delete { path, .. } => {
                    raw_paths.push(path.as_str());
                }
                PatchOperation::Rename { from, to, .. } => {
                    raw_paths.push(from.as_str());
                    raw_paths.push(to.as_str());
                }
            }
        }
        let mut resolved = HashMap::new();
        let mut requested = CapabilityDelta::default();
        let mut outside_targets = Vec::new();
        for input in raw_paths {
            if input.trim().is_empty() {
                return Err("apply_patch path must not be empty".into());
            }
            let (candidate, requirement) = self.permissions.approval_requirement_for_path(
                input,
                FilesystemAccess::Write,
                self.name(),
                "apply_patch",
            )?;
            resolved.entry(input.to_string()).or_insert(candidate);
            if let Some(requirement) = requirement {
                for root in requirement.requested.write_roots {
                    if !requested.write_roots.contains(&root) {
                        requested.write_roots.push(root);
                    }
                }
                if let ApprovalAction::ToolOperation {
                    target: Some(target),
                    ..
                } = requirement.action
                {
                    let display = target.display().to_string();
                    if !outside_targets.contains(&display) {
                        outside_targets.push(display);
                    }
                }
            }
        }
        let mut requirement = self.permissions.approval_requirement_for_delta(
            ApprovalAction::ToolOperation {
                tool: self.name().to_string(),
                operation: "apply_patch".to_string(),
                target: None,
            },
            requested,
            format!(
                "apply_patch requires write access outside its boundary: {}",
                outside_targets.join(", ")
            ),
        )?;
        if let Some(req) = requirement.as_mut() {
            req.requested_scope = args.approval_scope;
        }
        Ok((resolved, requirement))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct PatchHunk {
    old_text: String,
    new_text: String,
    #[serde(default)]
    replace_all: bool,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(in crate::tool) enum PatchOperation {
    Create {
        path: String,
        content: String,
    },
    Update {
        path: String,
        #[serde(default)]
        expected_sha256: Option<String>,
        hunks: Vec<PatchHunk>,
    },
    Delete {
        path: String,
        #[serde(default)]
        expected_sha256: Option<String>,
    },
    Rename {
        from: String,
        to: String,
        #[serde(default)]
        expected_sha256: Option<String>,
        #[serde(default)]
        hunks: Option<Vec<PatchHunk>>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ApplyPatchArgs {
    operations: Vec<PatchOperation>,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

struct PlannedReplacement {
    start: usize,
    end: usize,
    old_text: String,
    new_text: String,
}

enum PreparedWriteAction {
    Create {
        raw_path: String,
        abs_path: PathBuf,
        content: String,
        after_sha256: String,
        diff: String,
        lines_added: usize,
    },
    Update {
        raw_path: String,
        abs_path: PathBuf,
        before_content: String,
        before_sha256: String,
        before_permissions: Permissions,
        before_bytes: usize,
        after_content: String,
        after_sha256: String,
        diff: String,
        lines_added: usize,
        lines_removed: usize,
    },
    Delete {
        raw_path: String,
        abs_path: PathBuf,
        before_content: String,
        before_sha256: String,
        before_permissions: Permissions,
        before_bytes: usize,
        diff: String,
        lines_removed: usize,
    },
    Rename {
        raw_from: String,
        raw_to: String,
        abs_from: PathBuf,
        abs_to: PathBuf,
        before_content: String,
        before_sha256: String,
        before_permissions: Permissions,
        before_bytes: usize,
        after_content: String,
        after_sha256: String,
        diff: String,
        lines_added: usize,
        lines_removed: usize,
    },
}

enum RollbackRecord {
    RemoveCreated(PathBuf),
    RestoreFile {
        path: PathBuf,
        content: String,
        permissions: Permissions,
    },
    RestoreRename {
        from: PathBuf,
        to: PathBuf,
        original_content: String,
        permissions: Permissions,
    },
}

fn apply_hunks_to_text(
    path: &str,
    source: &str,
    hunks: &[PatchHunk],
) -> Result<(String, String, usize, usize), String> {
    if hunks.is_empty() {
        return Err(format!("patch hunks for '{path}' must not be empty"));
    }
    let mut replacements = Vec::new();
    for (index, hunk) in hunks.iter().enumerate() {
        if hunk.old_text.is_empty() {
            return Err(format!(
                "hunks[{index}].old_text for '{path}' must not be empty"
            ));
        }
        let matches = source
            .match_indices(&hunk.old_text)
            .map(|(start, _)| start)
            .collect::<Vec<_>>();
        if matches.is_empty() {
            return Err(format!(
                "hunks[{index}].old_text has no exact match in '{path}'; read the file again and include more context"
            ));
        }
        if !hunk.replace_all && matches.len() != 1 {
            return Err(format!(
                "hunks[{index}].old_text matches {} times in '{path}'; include more context or set replace_all=true",
                matches.len()
            ));
        }
        for start in matches
            .into_iter()
            .take(if hunk.replace_all { usize::MAX } else { 1 })
        {
            replacements.push(PlannedReplacement {
                start,
                end: start + hunk.old_text.len(),
                old_text: hunk.old_text.clone(),
                new_text: hunk.new_text.clone(),
            });
        }
    }
    replacements.sort_by_key(|r| r.start);
    for pair in replacements.windows(2) {
        if pair[0].end > pair[1].start {
            return Err(format!(
                "two patch hunk ranges overlap in '{path}'; merge them into one larger hunk"
            ));
        }
    }
    let mut updated = String::with_capacity(source.len());
    let mut cursor = 0usize;
    let mut line_delta = 0isize;
    let mut diff_hunks = Vec::new();
    let mut added = 0usize;
    let mut removed = 0usize;
    for r in &replacements {
        updated.push_str(&source[cursor..r.start]);
        updated.push_str(&r.new_text);
        let old_start = source[..r.start].bytes().filter(|b| *b == b'\n').count() + 1;
        let new_start = old_start.saturating_add_signed(line_delta);
        let old_count = diff_line_count(&r.old_text);
        let new_count = diff_line_count(&r.new_text);
        added += new_count;
        removed += old_count;
        diff_hunks.push((
            old_start,
            old_count,
            new_start,
            r.old_text.clone(),
            r.new_text.clone(),
        ));
        line_delta += new_count as isize - old_count as isize;
        cursor = r.end;
    }
    updated.push_str(&source[cursor..]);
    if updated == source {
        return Err(format!(
            "patch hunks for '{path}' produced no content change"
        ));
    }
    Ok((updated, replacement_diff(path, &diff_hunks), added, removed))
}

#[async_trait::async_trait]
impl Tool for ApplyPatchTool {
    fn name(&self) -> &str {
        "apply_patch"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "apply_patch".to_string(),
            description: "Atomically apply structured multi-file create, update, delete, and rename patch operations with pre-flight validation and rollback protection.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "operations": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_PATCH_OPERATIONS,
                        "items": {
                            "type": "object",
                            "properties": {
                                "op": { "type": "string", "enum": ["create", "update", "delete", "rename"] },
                                "path": { "type": "string" },
                                "from": { "type": "string" },
                                "to": { "type": "string" },
                                "content": { "type": "string" },
                                "expected_sha256": { "type": "string" },
                                "hunks": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "old_text": { "type": "string", "minLength": 1 },
                                            "new_text": { "type": "string" },
                                            "replace_all": { "type": "boolean", "default": false }
                                        },
                                        "required": ["old_text", "new_text"]
                                    }
                                }
                            },
                            "required": ["op"]
                        }
                    },
                    "dry_run": { "type": "boolean", "default": false },
                    "approval_scope": {
                        "type": "string",
                        "enum": ["once", "thread", "objective", "session"],
                        "default": "thread"
                    }
                },
                "required": ["operations"]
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
        ExecutionRetrySafety::AtMostOnce
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: ApplyPatchArgs = serde_json::from_str(arguments)?;
        let (_, requirement) = self.plan_permissions(&args)?;
        Ok(requirement)
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: ApplyPatchArgs = serde_json::from_str(arguments)?;
        let (resolved_paths, requirement) = self.plan_permissions(&args)?;
        if let Some(req) = requirement {
            self.permissions
                .authorize_delta(
                    req.action,
                    req.requested,
                    req.justification,
                    approval_context(),
                )
                .await?;
        }

        // Phase 1: pre-flight validation completely in memory before touching disk.
        let mut touched_abs = HashSet::new();
        let mut total_payload_bytes = 0usize;
        let mut prepared = Vec::with_capacity(args.operations.len());

        for op in &args.operations {
            match op {
                PatchOperation::Create { path, content } => {
                    let abs = resolved_paths
                        .get(path)
                        .cloned()
                        .ok_or_else(|| format!("unresolved path '{path}'"))?;
                    if !touched_abs.insert(abs.clone()) {
                        return Err(format!("duplicate target path '{path}' in apply_patch").into());
                    }
                    if content.len() > MAX_PATCH_FILE_BYTES {
                        return Err(format!(
                            "created file '{path}' exceeds {MAX_PATCH_FILE_BYTES} bytes"
                        )
                        .into());
                    }
                    total_payload_bytes = total_payload_bytes.saturating_add(content.len());
                    if total_payload_bytes > MAX_PATCH_TOTAL_BYTES {
                        return Err(format!(
                            "total apply_patch payload exceeds {MAX_PATCH_TOTAL_BYTES} bytes"
                        )
                        .into());
                    }
                    if std::fs::symlink_metadata(&abs).is_ok() {
                        return Err(format!("cannot create '{path}': target already exists").into());
                    }
                    let lines_added = diff_line_count(content);
                    let diff = format!(
                        "--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{lines_added} @@\n{}",
                        prefix_lines(content, '+')
                    );
                    prepared.push(PreparedWriteAction::Create {
                        raw_path: path.clone(),
                        abs_path: abs,
                        content: content.clone(),
                        after_sha256: sha256_hex(content.as_bytes()),
                        diff,
                        lines_added,
                    });
                }
                PatchOperation::Update {
                    path,
                    expected_sha256,
                    hunks,
                } => {
                    let abs = resolved_paths
                        .get(path)
                        .cloned()
                        .ok_or_else(|| format!("unresolved path '{path}'"))?;
                    if !touched_abs.insert(abs.clone()) {
                        return Err(format!("duplicate target path '{path}' in apply_patch").into());
                    }
                    let snapshot = read_text_snapshot(&abs)?;
                    if let Some(expected) = expected_sha256.as_deref() {
                        if snapshot.sha256 != expected {
                            return Err(format!(
                                "file version conflict: '{path}' has sha256={}, expected_sha256={expected}",
                                snapshot.sha256
                            )
                            .into());
                        }
                    }
                    let (after_content, diff, lines_added, lines_removed) =
                        apply_hunks_to_text(path, &snapshot.content, hunks)?;
                    if after_content.len() > MAX_PATCH_FILE_BYTES {
                        return Err(format!(
                            "updated file '{path}' exceeds {MAX_PATCH_FILE_BYTES} bytes"
                        )
                        .into());
                    }
                    total_payload_bytes = total_payload_bytes.saturating_add(after_content.len());
                    if total_payload_bytes > MAX_PATCH_TOTAL_BYTES {
                        return Err(format!(
                            "total apply_patch payload exceeds {MAX_PATCH_TOTAL_BYTES} bytes"
                        )
                        .into());
                    }
                    let after_sha256 = sha256_hex(after_content.as_bytes());
                    prepared.push(PreparedWriteAction::Update {
                        raw_path: path.clone(),
                        abs_path: abs,
                        before_content: snapshot.content,
                        before_sha256: snapshot.sha256,
                        before_permissions: snapshot.permissions,
                        before_bytes: snapshot.bytes,
                        after_content,
                        after_sha256,
                        diff,
                        lines_added,
                        lines_removed,
                    });
                }
                PatchOperation::Delete {
                    path,
                    expected_sha256,
                } => {
                    let abs = resolved_paths
                        .get(path)
                        .cloned()
                        .ok_or_else(|| format!("unresolved path '{path}'"))?;
                    if !touched_abs.insert(abs.clone()) {
                        return Err(format!("duplicate target path '{path}' in apply_patch").into());
                    }
                    let snapshot = read_text_snapshot(&abs)?;
                    if let Some(expected) = expected_sha256.as_deref() {
                        if snapshot.sha256 != expected {
                            return Err(format!(
                                "file version conflict: '{path}' has sha256={}, expected_sha256={expected}",
                                snapshot.sha256
                            )
                            .into());
                        }
                    }
                    let lines_removed = diff_line_count(&snapshot.content);
                    let diff = format!(
                        "--- a/{path}\n+++ /dev/null\n@@ -1,{lines_removed} +0,0 @@\n{}",
                        prefix_lines(&snapshot.content, '-')
                    );
                    prepared.push(PreparedWriteAction::Delete {
                        raw_path: path.clone(),
                        abs_path: abs,
                        before_content: snapshot.content,
                        before_sha256: snapshot.sha256,
                        before_permissions: snapshot.permissions,
                        before_bytes: snapshot.bytes,
                        diff,
                        lines_removed,
                    });
                }
                PatchOperation::Rename {
                    from,
                    to,
                    expected_sha256,
                    hunks,
                } => {
                    let abs_from = resolved_paths
                        .get(from)
                        .cloned()
                        .ok_or_else(|| format!("unresolved path '{from}'"))?;
                    let abs_to = resolved_paths
                        .get(to)
                        .cloned()
                        .ok_or_else(|| format!("unresolved path '{to}'"))?;
                    if abs_from == abs_to {
                        return Err(format!(
                            "rename source and destination are identical: '{from}'"
                        )
                        .into());
                    }
                    if !touched_abs.insert(abs_from.clone()) {
                        return Err(format!("duplicate path '{from}' in apply_patch").into());
                    }
                    if !touched_abs.insert(abs_to.clone()) {
                        return Err(format!("duplicate path '{to}' in apply_patch").into());
                    }
                    if std::fs::symlink_metadata(&abs_to).is_ok() {
                        return Err(format!(
                            "cannot rename '{from}' to '{to}': destination already exists"
                        )
                        .into());
                    }
                    let snapshot = read_text_snapshot(&abs_from)?;
                    if let Some(expected) = expected_sha256.as_deref() {
                        if snapshot.sha256 != expected {
                            return Err(format!(
                                "file version conflict: '{from}' has sha256={}, expected_sha256={expected}",
                                snapshot.sha256
                            )
                            .into());
                        }
                    }
                    let (after_content, diff, lines_added, lines_removed) = match hunks.as_deref() {
                        Some(hunks) if !hunks.is_empty() => {
                            let (updated, inner_diff, added, removed) =
                                apply_hunks_to_text(to, &snapshot.content, hunks)?;
                            (
                                updated,
                                format!("rename from {from}\nrename to {to}\n{inner_diff}"),
                                added,
                                removed,
                            )
                        }
                        _ => (
                            snapshot.content.clone(),
                            format!("rename from {from}\nrename to {to}\n"),
                            0,
                            0,
                        ),
                    };
                    if after_content.len() > MAX_PATCH_FILE_BYTES {
                        return Err(format!(
                            "renamed file '{to}' exceeds {MAX_PATCH_FILE_BYTES} bytes"
                        )
                        .into());
                    }
                    total_payload_bytes = total_payload_bytes.saturating_add(after_content.len());
                    if total_payload_bytes > MAX_PATCH_TOTAL_BYTES {
                        return Err(format!(
                            "total apply_patch payload exceeds {MAX_PATCH_TOTAL_BYTES} bytes"
                        )
                        .into());
                    }
                    let after_sha256 = sha256_hex(after_content.as_bytes());
                    prepared.push(PreparedWriteAction::Rename {
                        raw_from: from.clone(),
                        raw_to: to.clone(),
                        abs_from,
                        abs_to,
                        before_content: snapshot.content,
                        before_sha256: snapshot.sha256,
                        before_permissions: snapshot.permissions,
                        before_bytes: snapshot.bytes,
                        after_content,
                        after_sha256,
                        diff,
                        lines_added,
                        lines_removed,
                    });
                }
            }
        }

        if args.dry_run {
            return Ok(build_patch_response(true, &prepared));
        }

        // Phase 2: commit atomically with rollback compensation on failure.
        mark_physical_side_effect().await?;
        let mut rollback: Vec<RollbackRecord> = Vec::with_capacity(prepared.len());

        let commit_result: Result<(), String> = (|| {
            for action in &prepared {
                match action {
                    PreparedWriteAction::Create {
                        abs_path, content, ..
                    } => {
                        atomic_write_text(abs_path, content, None)?;
                        rollback.push(RollbackRecord::RemoveCreated(abs_path.clone()));
                    }
                    PreparedWriteAction::Update {
                        abs_path,
                        before_content,
                        before_permissions,
                        after_content,
                        ..
                    } => {
                        atomic_write_text(
                            abs_path,
                            after_content,
                            Some(before_permissions.clone()),
                        )?;
                        rollback.push(RollbackRecord::RestoreFile {
                            path: abs_path.clone(),
                            content: before_content.clone(),
                            permissions: before_permissions.clone(),
                        });
                    }
                    PreparedWriteAction::Delete {
                        abs_path,
                        before_content,
                        before_permissions,
                        ..
                    } => {
                        std::fs::remove_file(abs_path).map_err(|error| {
                            format!("failed to delete '{}': {error}", abs_path.display())
                        })?;
                        rollback.push(RollbackRecord::RestoreFile {
                            path: abs_path.clone(),
                            content: before_content.clone(),
                            permissions: before_permissions.clone(),
                        });
                    }
                    PreparedWriteAction::Rename {
                        abs_from,
                        abs_to,
                        before_content,
                        before_permissions,
                        after_content,
                        ..
                    } => {
                        if let Some(parent) = abs_to.parent() {
                            std::fs::create_dir_all(parent).map_err(|error| {
                                format!(
                                    "failed to create directory '{}': {error}",
                                    parent.display()
                                )
                            })?;
                        }
                        if before_content == after_content {
                            std::fs::rename(abs_from, abs_to).map_err(|error| {
                                format!(
                                    "failed to rename '{}' -> '{}': {error}",
                                    abs_from.display(),
                                    abs_to.display()
                                )
                            })?;
                        } else {
                            atomic_write_text(
                                abs_to,
                                after_content,
                                Some(before_permissions.clone()),
                            )?;
                            if let Err(error) = std::fs::remove_file(abs_from) {
                                let _ = std::fs::remove_file(abs_to);
                                return Err(format!(
                                    "failed to remove rename source '{}': {error}",
                                    abs_from.display()
                                ));
                            }
                        }
                        rollback.push(RollbackRecord::RestoreRename {
                            from: abs_from.clone(),
                            to: abs_to.clone(),
                            original_content: before_content.clone(),
                            permissions: before_permissions.clone(),
                        });
                    }
                }
            }
            Ok(())
        })();

        if let Err(error) = commit_result {
            for record in rollback.into_iter().rev() {
                match record {
                    RollbackRecord::RemoveCreated(path) => {
                        let _ = std::fs::remove_file(&path);
                    }
                    RollbackRecord::RestoreFile {
                        path,
                        content,
                        permissions,
                    } => {
                        let _ = atomic_write_text(&path, &content, Some(permissions));
                    }
                    RollbackRecord::RestoreRename {
                        from,
                        to,
                        original_content,
                        permissions,
                    } => {
                        let _ = atomic_write_text(&from, &original_content, Some(permissions));
                        let _ = std::fs::remove_file(&to);
                    }
                }
            }
            return Err(format!("apply_patch rolled back after failure: {error}").into());
        }

        for action in &prepared {
            match action {
                PreparedWriteAction::Create {
                    raw_path,
                    content,
                    after_sha256,
                    diff,
                    ..
                } => {
                    publish_file_change(
                        self.bus.as_ref(),
                        FileChangeRecord {
                            path: raw_path,
                            operation: "create",
                            before_sha256: None,
                            after_sha256,
                            bytes_before: 0,
                            bytes_after: content.len(),
                            diff,
                        },
                    )
                    .await?;
                }
                PreparedWriteAction::Update {
                    raw_path,
                    before_sha256,
                    before_bytes,
                    after_content,
                    after_sha256,
                    diff,
                    ..
                } => {
                    publish_file_change(
                        self.bus.as_ref(),
                        FileChangeRecord {
                            path: raw_path,
                            operation: "edit",
                            before_sha256: Some(before_sha256),
                            after_sha256,
                            bytes_before: *before_bytes,
                            bytes_after: after_content.len(),
                            diff,
                        },
                    )
                    .await?;
                }
                PreparedWriteAction::Delete {
                    raw_path,
                    before_sha256,
                    before_bytes,
                    diff,
                    ..
                } => {
                    publish_file_change(
                        self.bus.as_ref(),
                        FileChangeRecord {
                            path: raw_path,
                            operation: "delete",
                            before_sha256: Some(before_sha256),
                            after_sha256: "",
                            bytes_before: *before_bytes,
                            bytes_after: 0,
                            diff,
                        },
                    )
                    .await?;
                }
                PreparedWriteAction::Rename {
                    raw_to,
                    before_sha256,
                    before_bytes,
                    after_content,
                    after_sha256,
                    diff,
                    ..
                } => {
                    publish_file_change(
                        self.bus.as_ref(),
                        FileChangeRecord {
                            path: raw_to,
                            operation: "rename",
                            before_sha256: Some(before_sha256),
                            after_sha256,
                            bytes_before: *before_bytes,
                            bytes_after: after_content.len(),
                            diff,
                        },
                    )
                    .await?;
                }
            }
        }

        Ok(build_patch_response(false, &prepared))
    }
}

fn build_patch_response(dry_run: bool, prepared: &[PreparedWriteAction]) -> String {
    let mut remaining_diff_chars = MAX_PATCH_DIFF_CHARS;
    let mut any_truncated = false;
    let mut files = Vec::with_capacity(prepared.len());

    for action in prepared {
        let (path, from, op, sha256, added, removed, raw_diff) = match action {
            PreparedWriteAction::Create {
                raw_path,
                after_sha256,
                diff,
                lines_added,
                ..
            } => (
                raw_path.clone(),
                None::<String>,
                "create",
                Some(after_sha256.clone()),
                *lines_added,
                0usize,
                diff.as_str(),
            ),
            PreparedWriteAction::Update {
                raw_path,
                after_sha256,
                diff,
                lines_added,
                lines_removed,
                ..
            } => (
                raw_path.clone(),
                None::<String>,
                "update",
                Some(after_sha256.clone()),
                *lines_added,
                *lines_removed,
                diff.as_str(),
            ),
            PreparedWriteAction::Delete {
                raw_path,
                diff,
                lines_removed,
                ..
            } => (
                raw_path.clone(),
                None::<String>,
                "delete",
                None,
                0usize,
                *lines_removed,
                diff.as_str(),
            ),
            PreparedWriteAction::Rename {
                raw_from,
                raw_to,
                after_sha256,
                diff,
                lines_added,
                lines_removed,
                ..
            } => (
                raw_to.clone(),
                Some(raw_from.clone()),
                "rename",
                Some(after_sha256.clone()),
                *lines_added,
                *lines_removed,
                diff.as_str(),
            ),
        };
        let total_chars = raw_diff.chars().count();
        let diff_slice = if total_chars <= remaining_diff_chars {
            remaining_diff_chars -= total_chars;
            raw_diff.to_string()
        } else {
            any_truncated = true;
            let taken: String = raw_diff.chars().take(remaining_diff_chars).collect();
            remaining_diff_chars = 0;
            if taken.is_empty() {
                "...[diff truncated]".to_string()
            } else {
                format!("{taken}\n...[diff truncated]")
            }
        };
        let mut entry = serde_json::json!({
            "path": path,
            "op": op,
            "sha256": sha256,
            "lines_added": added,
            "lines_removed": removed,
            "diff": diff_slice,
        });
        if let Some(from_path) = from {
            entry["from"] = serde_json::json!(from_path);
        }
        files.push(entry);
    }

    serde_json::json!({
        "status": "ok",
        "dry_run": dry_run,
        "files_changed": files.len(),
        "files": files,
        "truncated": any_truncated,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permission::PermissionMode;
    use tempfile::TempDir;

    fn test_broker(root: &Path) -> Arc<PermissionBroker> {
        let config = PermissionConfig {
            mode: PermissionMode::RequestApproval,
            workspace_root: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        broker_from_config(Arc::new(config))
    }

    #[tokio::test]
    async fn apply_patch_supports_create_update_rename_delete_and_dry_run() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("a.txt"), "hello\nworld\n").unwrap();
        std::fs::write(dir.path().join("old.txt"), "alpha\nbeta\n").unwrap();
        std::fs::write(dir.path().join("obsolete.txt"), "bye\n").unwrap();
        let a_sha = sha256_hex(b"hello\nworld\n");

        let tool = ApplyPatchTool::new_with_permissions(test_broker(dir.path()));
        let args = serde_json::json!({
            "dry_run": true,
            "operations": [
                { "op": "create", "path": "sub/new.txt", "content": "created\n" },
                { "op": "update", "path": "a.txt", "expected_sha256": a_sha, "hunks": [{ "old_text": "world", "new_text": "morphz" }] },
                { "op": "rename", "from": "old.txt", "to": "moved.txt", "hunks": [{ "old_text": "beta", "new_text": "gamma" }] },
                { "op": "delete", "path": "obsolete.txt" }
            ]
        })
        .to_string();

        let preview: serde_json::Value =
            serde_json::from_str(&tool.execute(&args).await.unwrap()).unwrap();
        assert_eq!(preview["dry_run"], true);
        assert_eq!(preview["files_changed"], 4);
        assert!(!dir.path().join("sub/new.txt").exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "hello\nworld\n"
        );

        let real_args = serde_json::json!({
            "operations": [
                { "op": "create", "path": "sub/new.txt", "content": "created\n" },
                { "op": "update", "path": "a.txt", "expected_sha256": a_sha, "hunks": [{ "old_text": "world", "new_text": "morphz" }] },
                { "op": "rename", "from": "old.txt", "to": "moved.txt", "hunks": [{ "old_text": "beta", "new_text": "gamma" }] },
                { "op": "delete", "path": "obsolete.txt" }
            ]
        })
        .to_string();
        let applied: serde_json::Value =
            serde_json::from_str(&tool.execute(&real_args).await.unwrap()).unwrap();
        assert_eq!(applied["dry_run"], false);
        assert_eq!(applied["files_changed"], 4);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("sub/new.txt")).unwrap(),
            "created\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "hello\nmorphz\n"
        );
        assert!(!dir.path().join("old.txt").exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("moved.txt")).unwrap(),
            "alpha\ngamma\n"
        );
        assert!(!dir.path().join("obsolete.txt").exists());
    }

    #[tokio::test]
    async fn apply_patch_preflight_conflict_leaves_all_files_untouched() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("first.txt"), "one\n").unwrap();
        std::fs::write(dir.path().join("second.txt"), "two\n").unwrap();
        let tool = ApplyPatchTool::new_with_permissions(test_broker(dir.path()));

        let err = tool
            .execute(
                &serde_json::json!({
                    "operations": [
                        { "op": "update", "path": "first.txt", "hunks": [{ "old_text": "one", "new_text": "ONE" }] },
                        { "op": "update", "path": "second.txt", "expected_sha256": "deadbeef", "hunks": [{ "old_text": "two", "new_text": "TWO" }] }
                    ]
                })
                .to_string(),
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("conflict"), "unexpected error: {err}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("first.txt")).unwrap(),
            "one\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("second.txt")).unwrap(),
            "two\n"
        );
    }

    #[test]
    fn apply_patch_blocks_protected_paths_and_aggregates_outside_write_roots() {
        let dir = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let outside_a = outside.path().join("a.txt");
        let outside_b = outside.path().join("sub/b.txt");
        std::fs::write(&outside_a, "x").unwrap();
        std::fs::create_dir_all(outside.path().join("sub")).unwrap();
        std::fs::write(&outside_b, "y").unwrap();

        let tool = ApplyPatchTool::new_with_permissions(test_broker(dir.path()));

        let protected_err = tool
            .approval_requirement(
                &serde_json::json!({
                    "operations": [
                        { "op": "create", "path": ".env.local", "content": "SECRET=1\n" }
                    ]
                })
                .to_string(),
            )
            .unwrap_err()
            .to_string();
        assert!(
            protected_err.contains("protected_paths"),
            "unexpected: {protected_err}"
        );

        let req = tool
            .approval_requirement(
                &serde_json::json!({
                    "operations": [
                        { "op": "update", "path": outside_a, "hunks": [{ "old_text": "x", "new_text": "x2" }] },
                        { "op": "update", "path": outside_b, "hunks": [{ "old_text": "y", "new_text": "y2" }] }
                    ]
                })
                .to_string(),
            )
            .unwrap()
            .expect("outside paths must produce one aggregated approval requirement");
        assert_eq!(req.requested.write_roots.len(), 2);
        assert!(matches!(
            req.action,
            ApprovalAction::ToolOperation { ref tool, target: None, .. } if tool == "apply_patch"
        ));
    }
}
