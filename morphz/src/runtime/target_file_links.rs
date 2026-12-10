//! Zero-prompt provenance resolution and canonical `morphz://file/<target_id>?path=...`
//! link stamping for multi-target replies and fallback file reads.

use crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME;
use crate::execution_target::DEFAULT_EXECUTION_TARGET_ID;
use crate::memory::{ExecutionJobRecord, ExecutionTargetRecord, ExecutionTargetStatus};
use std::collections::{HashMap, HashSet};

pub(crate) const TARGET_FILE_PROXY_CALL_PREFIX: &str = "file-proxy:";
pub(crate) const TARGET_FILE_PROXY_STAGE_PATH: &str = "file-proxy-stage";

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedTargetFileUri {
    pub target_id: String,
    pub path: String,
}

pub(crate) fn is_valid_target_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(crate) fn percent_encode_query_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for byte in raw.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

pub(crate) fn target_is_proxy_unusable(target: &ExecutionTargetRecord) -> bool {
    target.status == ExecutionTargetStatus::Disabled
        || (target.id == DEFAULT_EXECUTION_TARGET_ID
            && matches!(
                target.metadata["availability"].as_str(),
                Some(
                    "artifact_transfer_only"
                        | "runtime_host_only"
                        | "runtime_host_and_artifact_transfer"
                        | "disabled_by_configuration"
                )
            ))
}

fn decode_percent_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn has_control_chars(value: &str) -> bool {
    value.chars().any(|ch| ch == '\0' || ch.is_control())
}

fn is_windows_drive_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

fn is_posix_abs_path(value: &str) -> bool {
    value.starts_with('/') && !value.starts_with("//")
}

fn strip_file_uri_to_os_path(raw: &str, decode_percent: bool) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 8192 || has_control_chars(trimmed) {
        return None;
    }
    if let Some(after_scheme) = trimmed.strip_prefix("file:") {
        if trimmed.contains('?') || trimmed.contains('#') {
            return None;
        }
        let rest = if let Some(r) = after_scheme.strip_prefix("///") {
            format!("/{r}")
        } else if let Some(r) = after_scheme.strip_prefix("//localhost/") {
            format!("/{r}")
        } else if after_scheme.starts_with("//") {
            return None;
        } else if after_scheme.starts_with('/') {
            after_scheme.to_string()
        } else {
            return None;
        };
        if rest.contains("%2f")
            || rest.contains("%2F")
            || rest.contains("%5c")
            || rest.contains("%5C")
        {
            return None;
        }
        let decoded = if decode_percent {
            decode_percent_utf8(&rest)?
        } else {
            rest
        };
        if has_control_chars(&decoded) || decoded.contains('\\') || decoded.starts_with("//") {
            return None;
        }
        let os_path = if decoded.len() >= 4
            && decoded.starts_with('/')
            && decoded.as_bytes()[1].is_ascii_alphabetic()
            && decoded.as_bytes()[2] == b':'
            && decoded.as_bytes()[3] == b'/'
        {
            decoded[1..].to_string()
        } else {
            decoded
        };
        return Some(os_path);
    }
    if decode_percent && trimmed.contains('%') {
        if trimmed.contains("%2f")
            || trimmed.contains("%2F")
            || trimmed.contains("%5c")
            || trimmed.contains("%5C")
        {
            return None;
        }
        let decoded = decode_percent_utf8(trimmed)?;
        if has_control_chars(&decoded) {
            return None;
        }
        return Some(decoded);
    }
    Some(trimmed.to_string())
}

fn collapse_slashes_and_dots(raw: &str) -> Option<String> {
    let unified = raw.replace('\\', "/");
    if unified.is_empty() || has_control_chars(&unified) {
        return None;
    }
    let trimmed = if unified.len() > 1 {
        unified.trim_end_matches('/')
    } else {
        unified.as_str()
    };
    if trimmed.is_empty() {
        return None;
    }
    if is_windows_drive_path(trimmed) {
        let drive = &trimmed[..2];
        let rest = &trimmed[2..];
        let mut parts = Vec::new();
        for seg in rest.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                return None;
            }
            parts.push(seg);
        }
        return if parts.is_empty() {
            Some(format!("{drive}/"))
        } else {
            Some(format!("{drive}/{}", parts.join("/")))
        };
    }
    if trimmed.starts_with('/') {
        let mut parts = Vec::new();
        for seg in trimmed.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                return None;
            }
            parts.push(seg);
        }
        return if parts.is_empty() {
            Some("/".to_string())
        } else {
            Some(format!("/{}", parts.join("/")))
        };
    }
    let tilde_prefix = trimmed.starts_with("~/");
    let body = if tilde_prefix { &trimmed[2..] } else { trimmed };
    let mut parts = Vec::new();
    for seg in body.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return None;
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return None;
    }
    if tilde_prefix {
        Some(format!("~/{}", parts.join("/")))
    } else {
        Some(parts.join("/"))
    }
}

pub(crate) fn normalize_file_path(raw: &str) -> Option<String> {
    let os_path = strip_file_uri_to_os_path(raw, false)?;
    collapse_slashes_and_dots(&os_path)
}

pub(crate) fn normalize_workspace_root(raw: &str) -> Option<String> {
    let norm = normalize_file_path(raw)?;
    if norm == "/" || (norm.len() == 3 && norm.ends_with(":/")) {
        return None;
    }
    Some(norm)
}

pub(crate) fn format_target_file_uri(target_id: &str, path: &str) -> Option<String> {
    let target_id = target_id.trim();
    if !is_valid_target_id(target_id) {
        return None;
    }
    let trimmed = path.trim();
    if trimmed.is_empty()
        || trimmed.len() > 4096
        || has_control_chars(trimmed)
        || trimmed.ends_with('/')
        || trimmed.ends_with('\\')
    {
        return None;
    }
    if !is_posix_abs_path(trimmed) && !is_windows_drive_path(trimmed) {
        // Relative path validation matching validate_requested_path & relativeFileLink
        if trimmed.contains('\\') || trimmed.starts_with("//") || trimmed.starts_with('/') {
            return None;
        }
        let without_dot = trimmed.strip_prefix("./").unwrap_or(trimmed);
        if without_dot.is_empty()
            || without_dot
                .split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return None;
        }
    }
    Some(format!(
        "morphz://file/{}?path={}",
        target_id,
        percent_encode_query_value(trimmed)
    ))
}

#[cfg(test)]
pub(crate) fn parse_target_file_uri(uri: &str) -> Option<ParsedTargetFileUri> {
    let rest = uri.strip_prefix("morphz://file/")?;
    let (target_id, query) = rest.split_once('?')?;
    if !is_valid_target_id(target_id) {
        return None;
    }
    let encoded_path = query.strip_prefix("path=")?;
    if encoded_path.contains('&') || encoded_path.contains('#') {
        return None;
    }
    let path = decode_percent_utf8(encoded_path)?;
    if path.is_empty() || path.len() > 4096 || has_control_chars(&path) {
        return None;
    }
    Some(ParsedTargetFileUri {
        target_id: target_id.to_string(),
        path,
    })
}

fn infer_home_dir_from_workspace_root(workspace_root: &str) -> Option<String> {
    let norm = normalize_workspace_root(workspace_root)?;
    let parts: Vec<&str> = norm.trim_start_matches('/').split('/').collect();
    if parts.len() >= 2 && matches!(parts[0], "Users" | "home") && !parts[1].is_empty() {
        return Some(format!("/{}/{}", parts[0], parts[1]));
    }
    if !parts.is_empty() && parts[0] == "root" {
        return Some("/root".to_string());
    }
    None
}

fn join_normalized_paths(base: &str, rel: &str) -> Option<String> {
    let base_norm = collapse_slashes_and_dots(base)?;
    let rel_norm = collapse_slashes_and_dots(rel)?;
    if rel_norm.starts_with('/') || is_windows_drive_path(&rel_norm) || rel_norm.starts_with("~/") {
        return Some(rel_norm);
    }
    if base_norm == "/" {
        Some(format!("/{rel_norm}"))
    } else {
        Some(format!("{base_norm}/{rel_norm}"))
    }
}

fn expand_path_variants(raw: &str, cwd: Option<&str>, workspace_root: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(norm) = normalize_file_path(raw) else {
        return out;
    };
    if norm == "." {
        return out;
    }
    out.push(norm.clone());

    let ws_norm = workspace_root.and_then(normalize_workspace_root);
    let home = ws_norm
        .as_deref()
        .and_then(infer_home_dir_from_workspace_root);

    let cwd_abs = cwd.and_then(|raw_cwd| {
        let norm_cwd = normalize_file_path(raw_cwd)?;
        if let Some(stripped) = norm_cwd.strip_prefix("~/") {
            home.as_deref().map(|h| format!("{h}/{stripped}"))
        } else if is_posix_abs_path(&norm_cwd) || is_windows_drive_path(&norm_cwd) {
            Some(norm_cwd)
        } else if let Some(ws) = ws_norm.as_deref() {
            join_normalized_paths(ws, &norm_cwd)
        } else {
            None
        }
    });

    if let Some(stripped) = norm.strip_prefix("~/") {
        if let Some(h) = home.as_deref() {
            out.push(format!("{h}/{stripped}"));
        }
    } else if !is_posix_abs_path(&norm) && !is_windows_drive_path(&norm) {
        if let Some(base) = cwd_abs.as_deref().or(ws_norm.as_deref()) {
            if let Some(joined) = join_normalized_paths(base, &norm) {
                if let Some(ws) = ws_norm.as_deref() {
                    if let Some(rel_to_ws) = joined.strip_prefix(&format!("{ws}/")) {
                        if !out.iter().any(|existing| existing == rel_to_ws) {
                            out.push(rel_to_ws.to_string());
                        }
                    }
                }
                out.push(joined);
            }
        }
    } else if let Some(ws) = ws_norm.as_deref() {
        if let Some(rel) = norm.strip_prefix(&format!("{ws}/")) {
            out.push(rel.to_string());
        }
    }
    out
}

fn split_shell_tokens(command: &str) -> Vec<(String, bool)> {
    // Returns (token, after_redirect)
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut after_redirect = false;
    let mut chars = command.chars().peekable();

    let flush = |cur: &mut String, redir: &mut bool, out: &mut Vec<(String, bool)>| {
        if !cur.is_empty() {
            let tok = std::mem::take(cur);
            out.push((tok, *redir));
            *redir = false;
        }
    };

    while let Some(ch) = chars.next() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '\'' | '"' => quote = Some(ch),
            ' ' | '\t' | '\n' | '\r' => flush(&mut current, &mut after_redirect, &mut tokens),
            ';' | '|' | '&' | '(' | ')' => {
                flush(&mut current, &mut after_redirect, &mut tokens);
                after_redirect = false;
            }
            '>' => {
                let is_fd_prefix = current == "1" || current == "2";
                if is_fd_prefix {
                    current.clear();
                } else {
                    flush(&mut current, &mut after_redirect, &mut tokens);
                }
                if chars.peek() == Some(&'>') {
                    chars.next();
                }
                after_redirect = true;
            }
            '<' => {
                flush(&mut current, &mut after_redirect, &mut tokens);
                after_redirect = true;
            }
            _ => current.push(ch),
        }
    }
    flush(&mut current, &mut after_redirect, &mut tokens);
    tokens
}

fn extract_exec_command_paths(command: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (raw_token, after_redirect) in split_shell_tokens(command) {
        let mut candidates = vec![raw_token.as_str()];
        if let Some((_flag, val)) = raw_token.split_once('=') {
            if !val.is_empty() {
                candidates.push(val);
            }
        }
        for cand in candidates {
            let clean = cand.trim_matches(|c| matches!(c, ',' | ';' | ')' | '(' | '"' | '\''));
            if clean.is_empty()
                || clean.ends_with('/')
                || clean.ends_with('\\')
                || clean.contains('*')
                || clean.contains('?')
                || clean.contains('$')
                || clean.starts_with("//")
                || matches!(
                    clean,
                    "/dev/null" | "/dev/stdin" | "/dev/stdout" | "/dev/stderr"
                )
            {
                continue;
            }
            let looks_like_path = clean.starts_with('/')
                || clean.starts_with("~/")
                || clean.starts_with("./")
                || is_windows_drive_path(clean)
                || (after_redirect && !clean.starts_with('-') && !clean.contains("://"));
            if looks_like_path {
                out.push(clean.to_string());
            }
        }
    }
    out
}

pub(crate) fn extract_job_file_paths(
    job: &ExecutionJobRecord,
    workspace_roots_by_target: &HashMap<String, String>,
) -> Vec<(String, String)> {
    if job.tool_name == ARTIFACT_TRANSFER_TOOL_NAME {
        let is_proxy_stage = job.tool_call_id.starts_with(TARGET_FILE_PROXY_CALL_PREFIX)
            || job
                .request
                .get("destination")
                .and_then(|d| d.get("path"))
                .and_then(serde_json::Value::as_str)
                == Some(TARGET_FILE_PROXY_STAGE_PATH);
        if is_proxy_stage {
            return Vec::new();
        }
        let mut results = Vec::new();
        for side in ["source", "destination"] {
            if let Some(obj) = job.request.get(side).and_then(serde_json::Value::as_object) {
                let target_id = obj
                    .get("target_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&job.target_id);
                if let Some(path) = obj.get("path").and_then(serde_json::Value::as_str) {
                    let ws_root = workspace_roots_by_target.get(target_id).map(String::as_str);
                    for variant in expand_path_variants(path, None, ws_root) {
                        results.push((target_id.to_string(), variant));
                    }
                }
            }
        }
        return results;
    }

    let target_id = job.target_id.as_str();
    let ws_root = workspace_roots_by_target.get(target_id).map(String::as_str);
    let cwd = job.request.get("cwd").and_then(serde_json::Value::as_str);
    let mut raw_paths = Vec::new();

    for key in ["path", "file_path"] {
        if let Some(path) = job.request.get(key).and_then(serde_json::Value::as_str) {
            if !matches!(path.trim(), "" | "." | "./") {
                raw_paths.push(path.to_string());
            }
        }
    }
    if let Some(paths) = job
        .request
        .get("paths")
        .and_then(serde_json::Value::as_array)
    {
        for item in paths {
            if let Some(path) = item.as_str() {
                if !matches!(path.trim(), "" | "." | "./") {
                    raw_paths.push(path.to_string());
                }
            }
        }
    }
    if matches!(job.tool_name.as_str(), "exec" | "exec/background") {
        if let Some(cmd) = job
            .request
            .get("command")
            .and_then(serde_json::Value::as_str)
        {
            raw_paths.extend(extract_exec_command_paths(cmd));
        }
    }

    let mut out = Vec::new();
    for raw in raw_paths {
        for variant in expand_path_variants(&raw, cwd, ws_root) {
            out.push((target_id.to_string(), variant));
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub(crate) struct FileTargetProvenance {
    pinned_target: Option<String>,
    turn_exact_paths: HashMap<String, HashSet<String>>,
    turn_targets: HashSet<String>,
    recent_exact_paths: HashMap<String, HashSet<String>>,
    workspace_roots: Vec<(String, String)>,
    target_platforms: HashMap<String, Option<String>>,
    allowed_targets: HashSet<String>,
    online_targets: HashSet<String>,
}

impl FileTargetProvenance {
    pub(crate) fn from_pinned_target(target: &ExecutionTargetRecord) -> Self {
        let mut provenance = Self::from_targets_and_jobs(std::slice::from_ref(target), &[], &[]);
        provenance.turn_targets.insert(target.id.clone());
        provenance.pinned_target = Some(target.id.clone());
        provenance
    }

    pub(crate) fn from_targets_and_jobs(
        authorized_targets: &[ExecutionTargetRecord],
        turn_jobs: &[ExecutionJobRecord],
        recent_jobs: &[ExecutionJobRecord],
    ) -> Self {
        let mut allowed_targets = HashSet::new();
        let mut online_targets = HashSet::new();
        let mut workspace_roots = Vec::new();
        let mut ws_by_target = HashMap::new();
        let mut target_platforms = HashMap::new();

        for target in authorized_targets {
            if target_is_proxy_unusable(target) {
                continue;
            }
            allowed_targets.insert(target.id.clone());
            if target.status == ExecutionTargetStatus::Online {
                online_targets.insert(target.id.clone());
            }
            target_platforms.insert(target.id.clone(), target.platform.clone());
            if let Some(root) = target
                .workspace_root
                .as_deref()
                .and_then(normalize_workspace_root)
            {
                ws_by_target.insert(target.id.clone(), root.clone());
                workspace_roots.push((target.id.clone(), root));
            }
        }

        let mut provenance = Self {
            pinned_target: None,
            turn_exact_paths: HashMap::new(),
            turn_targets: HashSet::new(),
            recent_exact_paths: HashMap::new(),
            workspace_roots,
            target_platforms,
            allowed_targets,
            online_targets,
        };

        for job in turn_jobs {
            if is_internal_proxy_job(job) {
                continue;
            }
            if provenance.allowed_targets.contains(&job.target_id) {
                provenance.turn_targets.insert(job.target_id.clone());
            }
            for (target_id, path) in extract_job_file_paths(job, &ws_by_target) {
                if provenance.allowed_targets.contains(&target_id) {
                    provenance
                        .turn_exact_paths
                        .entry(path)
                        .or_default()
                        .insert(target_id);
                }
            }
        }

        for job in recent_jobs {
            if is_internal_proxy_job(job) {
                continue;
            }
            for (target_id, path) in extract_job_file_paths(job, &ws_by_target) {
                if provenance.allowed_targets.contains(&target_id) {
                    provenance
                        .recent_exact_paths
                        .entry(path)
                        .or_default()
                        .insert(target_id);
                }
            }
        }

        provenance
    }

    fn path_platform_compatible(&self, target_id: &str, norm_path: &str) -> bool {
        let is_win_path = is_windows_drive_path(norm_path);
        let is_posix_path = norm_path.starts_with('/') || norm_path.starts_with("~/");
        let target_is_windows = self
            .target_platforms
            .get(target_id)
            .and_then(|p| p.as_deref())
            .map(|p| {
                let lower = p.to_ascii_lowercase();
                lower.starts_with("win32") || lower.starts_with("windows")
            })
            .unwrap_or_else(|| {
                self.workspace_roots
                    .iter()
                    .find(|(id, _)| id == target_id)
                    .is_some_and(|(_, root)| is_windows_drive_path(root))
            });
        if is_win_path {
            target_is_windows
        } else if is_posix_path {
            !target_is_windows
        } else {
            true
        }
    }

    fn pick_unique_preferring_online<'a>(
        &'a self,
        candidates: &'a HashSet<String>,
    ) -> Option<&'a str> {
        if candidates.len() == 1 {
            return candidates.iter().next().map(String::as_str);
        }
        if candidates.len() > 1 {
            let mut online = candidates
                .iter()
                .filter(|id| self.online_targets.contains(*id));
            let first = online.next()?;
            if online.next().is_none() {
                return Some(first.as_str());
            }
        }
        None
    }

    pub(crate) fn resolve_unique_target(&self, raw_path: &str) -> Option<&str> {
        let norm = normalize_file_path(raw_path)?;
        if let Some(pinned) = self.pinned_target.as_deref() {
            if norm.starts_with("~/")
                || !self.allowed_targets.contains(pinned)
                || !self.path_platform_compatible(pinned, &norm)
            {
                return None;
            }
            // The frozen target is authoritative; an absolute path outside
            // its known workspace cannot be inferred from another node.
            if (is_posix_abs_path(&norm) || is_windows_drive_path(&norm))
                && !self.workspace_roots.iter().any(|(candidate, root)| {
                    candidate == pinned
                        && (norm == *root
                            || root == "/"
                            || norm
                                .strip_prefix(root.as_str())
                                .is_some_and(|tail| tail.starts_with('/')))
                })
            {
                return None;
            }
            return Some(pinned);
        }

        // 1. Exact path match from this turn's physical Jobs.
        if let Some(targets) = self.turn_exact_paths.get(&norm) {
            if !targets.is_empty() {
                return self.pick_unique_preferring_online(targets);
            }
        }

        // 2. Authorized targets whose workspace_root matches this absolute path.
        let prefix_matches: HashSet<&str> =
            if is_posix_abs_path(&norm) || is_windows_drive_path(&norm) {
                self.workspace_roots
                    .iter()
                    .filter(|(_, root)| {
                        norm == *root
                            || norm
                                .strip_prefix(root.as_str())
                                .is_some_and(|rest| rest.starts_with('/'))
                    })
                    .map(|(id, _)| id.as_str())
                    .collect()
            } else {
                HashSet::new()
            };

        if prefix_matches.len() == 1 {
            return prefix_matches.into_iter().next();
        }
        if prefix_matches.len() > 1 {
            let online_prefix_matches: HashSet<&str> = prefix_matches
                .iter()
                .copied()
                .filter(|id| self.online_targets.contains(*id))
                .collect();
            if online_prefix_matches.len() == 1 {
                return online_prefix_matches.into_iter().next();
            }
            let effective_matches = if online_prefix_matches.is_empty() {
                prefix_matches
            } else {
                online_prefix_matches
            };

            // Multiple online nodes share the same workspace_root (e.g. /Users/shafreeck across Macs).
            // Check recent exact paths first, then single active turn target intersection.
            if let Some(recent) = self.recent_exact_paths.get(&norm) {
                let valid_recent: Vec<&str> = recent
                    .iter()
                    .map(String::as_str)
                    .filter(|id| effective_matches.contains(id))
                    .collect();
                if valid_recent.len() == 1 {
                    return Some(valid_recent[0]);
                }
                if valid_recent.len() > 1 {
                    return None;
                }
            }
            if let Some(only) = self.pick_unique_preferring_online(&self.turn_targets) {
                if effective_matches.contains(only) {
                    return Some(only);
                }
            }
            return None;
        }

        // 3. Single target executed in this turn (when path does not clash with other nodes' roots).
        if let Some(only) = self.pick_unique_preferring_online(&self.turn_targets) {
            if self.path_platform_compatible(only, &norm) {
                return Some(only);
            }
        }

        // 4. Recent bounded session exact path match.
        if let Some(recent) = self.recent_exact_paths.get(&norm) {
            if let Some(only) = self.pick_unique_preferring_online(recent) {
                return Some(only);
            }
        }

        None
    }

    pub(crate) fn has_exact_path(&self, raw_path: &str) -> bool {
        let Some(norm) = normalize_file_path(raw_path) else {
            return false;
        };
        self.turn_exact_paths.contains_key(&norm) || self.recent_exact_paths.contains_key(&norm)
    }
}

fn is_internal_proxy_job(job: &ExecutionJobRecord) -> bool {
    job.tool_name == ARTIFACT_TRANSFER_TOOL_NAME
        && (job.tool_call_id.starts_with(TARGET_FILE_PROXY_CALL_PREFIX)
            || job
                .request
                .get("destination")
                .and_then(|d| d.get("path"))
                .and_then(serde_json::Value::as_str)
                == Some(TARGET_FILE_PROXY_STAGE_PATH))
}

/// Fast check before running any DB queries for reply link stamping.
pub(crate) fn markdown_has_candidate_file_reference(markdown: &str) -> bool {
    if markdown.contains("](") || markdown.contains("file:") || markdown.contains(":\\") {
        return true;
    }
    let mut prev: Option<char> = None;
    for (idx, ch) in markdown.char_indices() {
        if ch == '/' {
            let next_ok = markdown[idx + 1..]
                .chars()
                .next()
                .is_some_and(|n| !n.is_whitespace() && n != '/');
            let prev_ok = prev.is_none_or(|p| {
                !p.is_ascii_alphanumeric()
                    && !matches!(p, '_' | '.' | ':' | '/' | '@' | '\\' | '-' | '<')
            });
            if next_ok && prev_ok {
                return true;
            }
        }
        prev = Some(ch);
    }
    false
}

fn parse_fence_open(line: &str) -> Option<(u8, usize)> {
    let trimmed = line
        .strip_prefix("   ")
        .or_else(|| line.strip_prefix("  "))
        .or_else(|| line.strip_prefix(' '))
        .unwrap_or(line);
    let bytes = trimmed.as_bytes();
    let ch = *bytes.first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let len = bytes.iter().take_while(|&&b| b == ch).count();
    if len < 3 {
        return None;
    }
    let rest = &trimmed[len..];
    if ch == b'`' && rest.contains('`') {
        return None;
    }
    Some((ch, len))
}

fn is_fence_close(line: &str, fence_ch: u8, fence_len: usize) -> bool {
    let trimmed = line
        .strip_prefix("   ")
        .or_else(|| line.strip_prefix("  "))
        .or_else(|| line.strip_prefix(' '))
        .unwrap_or(line);
    let bytes = trimmed.as_bytes();
    let len = bytes.iter().take_while(|&&b| b == fence_ch).count();
    if len < fence_len {
        return false;
    }
    trimmed[len..]
        .bytes()
        .all(|b| matches!(b, b' ' | b'\t' | b'\r'))
}

fn skip_inline_code_end(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'`') {
        return None;
    }
    let tick_len = bytes[start..].iter().take_while(|&&b| b == b'`').count();
    let mut i = start + tick_len;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let run = bytes[i..].iter().take_while(|&&b| b == b'`').count();
            if run == tick_len {
                return Some(i + run);
            }
            i += run;
        } else {
            i += 1;
        }
    }
    None
}

struct ParsedMarkdownLink<'a> {
    label_slice: &'a str,
    dest_raw: &'a str,
    dest_unwrapped: &'a str,
    title_suffix: &'a str,
    total_len: usize,
}

fn parse_inline_markdown_link(input: &str) -> Option<ParsedMarkdownLink<'_>> {
    let bytes = input.as_bytes();
    if bytes.first() != Some(&b'[') {
        return None;
    }
    let mut i = 1;
    let mut bracket_depth = 1usize;
    let mut close_bracket = None;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if b == b'`' {
            if let Some(end) = skip_inline_code_end(bytes, i) {
                i = end;
                continue;
            }
        }
        if b == b'\n' || b == b'\r' {
            return None;
        }
        if b == b'[' {
            bracket_depth += 1;
        } else if b == b']' {
            bracket_depth -= 1;
            if bracket_depth == 0 {
                close_bracket = Some(i);
                break;
            }
        }
        i += 1;
    }
    let close_bracket = close_bracket?;
    if bytes.get(close_bracket + 1) != Some(&b'(') {
        return None;
    }

    let label_slice = &input[..=close_bracket];
    let mut pos = close_bracket + 2;
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
        pos += 1;
    }
    if pos >= bytes.len() {
        return None;
    }

    let (dest_start, dest_end, dest_unwrapped) = if bytes[pos] == b'<' {
        let content_start = pos + 1;
        let mut j = content_start;
        while j < bytes.len() {
            if bytes[j] == b'\\' && j + 1 < bytes.len() {
                j += 2;
                continue;
            }
            if matches!(bytes[j], b'\n' | b'\r' | b'<') {
                return None;
            }
            if bytes[j] == b'>' {
                break;
            }
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b'>' {
            return None;
        }
        pos = j + 1;
        (content_start - 1, j + 1, &input[content_start..j])
    } else {
        let content_start = pos;
        let mut paren_depth = 0usize;
        while pos < bytes.len() {
            let b = bytes[pos];
            if b == b'\\' && pos + 1 < bytes.len() {
                pos += 2;
                continue;
            }
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r') || b.is_ascii_control() {
                break;
            }
            if b == b'(' {
                paren_depth += 1;
            } else if b == b')' {
                if paren_depth == 0 {
                    break;
                }
                paren_depth -= 1;
            }
            pos += 1;
        }
        if pos == content_start || paren_depth != 0 {
            return None;
        }
        (content_start, pos, &input[content_start..pos])
    };

    let suffix_start = pos;
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
        pos += 1;
    }
    if pos < bytes.len() && bytes[pos] != b')' {
        // Optional title: "...", '...', or (...)
        let delim_close = match bytes[pos] {
            b'"' => b'"',
            b'\'' => b'\'',
            b'(' => b')',
            _ => return None,
        };
        pos += 1;
        while pos < bytes.len() {
            if bytes[pos] == b'\\' && pos + 1 < bytes.len() {
                pos += 2;
                continue;
            }
            if matches!(bytes[pos], b'\n' | b'\r') {
                return None;
            }
            if bytes[pos] == delim_close {
                pos += 1;
                break;
            }
            pos += 1;
        }
        while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
            pos += 1;
        }
    }
    if bytes.get(pos) != Some(&b')') {
        return None;
    }

    Some(ParsedMarkdownLink {
        label_slice,
        dest_raw: &input[dest_start..dest_end],
        dest_unwrapped,
        title_suffix: &input[suffix_start..pos],
        total_len: pos + 1,
    })
}

fn is_relative_file_link(value: &str) -> bool {
    if value.is_empty() || value.len() > 4096 || value.starts_with('/') || value.starts_with('\\') {
        return false;
    }
    if value.contains('?')
        || value.contains('#')
        || value.contains('\\')
        || has_control_chars(value)
    {
        return false;
    }
    // Reject any URL scheme like http:, morphz:, data:, javascript:
    let lower_bytes = value.as_bytes();
    if let Some(colon) = lower_bytes.iter().position(|&b| b == b':') {
        if colon > 0
            && lower_bytes[..colon]
                .iter()
                .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        {
            return false;
        }
    }
    let lowered = value.to_ascii_lowercase();
    if lowered.contains("%2f") || lowered.contains("%5c") {
        return false;
    }
    let Some(decoded) = decode_percent_utf8(value) else {
        return false;
    };
    if has_control_chars(&decoded) || decoded.contains('\\') {
        return false;
    }
    let body = decoded.strip_prefix("./").unwrap_or(&decoded);
    let parts: Vec<&str> = body.split('/').collect();
    if parts.is_empty()
        || parts
            .iter()
            .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return false;
    }
    let last = *parts.last().unwrap_or(&"");
    let Some((stem, ext)) = last.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && !ext.is_empty()
        && ext.len() <= 12
        && ext.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn extract_stampable_link_path(dest: &str, is_inline_code: bool) -> Option<String> {
    let trimmed = dest.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || has_control_chars(trimmed) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("morphz:")
        || lower.starts_with("http:")
        || lower.starts_with("https:")
        || lower.starts_with("mailto:")
        || trimmed.starts_with('#')
        || trimmed.starts_with("//")
        || trimmed.starts_with("/api/")
        || trimmed.starts_with("/artifacts/")
        || trimmed == "/api"
        || trimmed == "/artifacts"
    {
        return None;
    }
    if lower.starts_with("file:") {
        return strip_file_uri_to_os_path(trimmed, !is_inline_code);
    }
    if is_posix_abs_path(trimmed) || is_windows_drive_path(trimmed) {
        return if is_inline_code {
            Some(trimmed.to_string())
        } else {
            strip_file_uri_to_os_path(trimmed, true)
        };
    }
    if !is_inline_code && is_relative_file_link(trimmed) {
        return Some(trimmed.to_string());
    }
    None
}

fn has_file_extension(path: &str) -> bool {
    let last = path.replace('\\', "/");
    let segment = last.rsplit('/').find(|s| !s.is_empty()).unwrap_or("");
    let Some((stem, ext)) = segment.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && !ext.is_empty()
        && ext.len() <= 12
        && ext.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_plain_boundary_char(ch: char) -> bool {
    !ch.is_ascii_alphanumeric() && !matches!(ch, '_' | '.' | ':' | '/' | '@' | '\\' | '-' | '<')
}

fn is_plain_stop_char(ch: char) -> bool {
    ch.is_control()
        || ch.is_whitespace()
        || matches!(
            ch,
            '<' | '>'
                | '"'
                | '\''
                | '`'
                | '['
                | ']'
                | '{'
                | '}'
                | '|'
                | ','
                | ';'
                | '，'
                | '。'
                | '；'
                | '：'
                | '！'
                | '？'
                | '、'
                | '（'
                | '）'
                | '【'
                | '】'
                | '《'
                | '》'
                | '「'
                | '」'
                | '『'
                | '』'
                | '“'
                | '”'
                | '‘'
                | '’'
        )
}

fn scan_plain_token_len(rest: &str, trim_trailing_punct: bool) -> usize {
    let mut end = rest.len();
    let mut paren_depth = 0usize;
    for (idx, ch) in rest.char_indices() {
        if is_plain_stop_char(ch) {
            end = idx;
            break;
        }
        if ch == '(' {
            paren_depth += 1;
        } else if ch == ')' {
            if paren_depth == 0 {
                end = idx;
                break;
            }
            paren_depth -= 1;
        }
    }
    if !trim_trailing_punct {
        return end;
    }
    rest[..end]
        .trim_end_matches(['.', ':', '!', '?', '~'])
        .len()
}

fn stamp_prose_segment(segment: &str, provenance: &FileTargetProvenance, out: &mut String) {
    let bytes = segment.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next_char = segment[i + 1..]
                .chars()
                .next()
                .map(char::len_utf8)
                .unwrap_or(1);
            out.push_str(&segment[i..i + 1 + next_char]);
            i += 1 + next_char;
            continue;
        }
        // Leave images untouched: ![alt](src)
        if bytes[i] == b'!' && bytes.get(i + 1) == Some(&b'[') {
            if let Some(link) = parse_inline_markdown_link(&segment[i + 1..]) {
                out.push('!');
                out.push_str(&segment[i + 1..i + 1 + link.total_len]);
                i += 1 + link.total_len;
                continue;
            }
        }
        // Existing Markdown link [label](dest)
        if bytes[i] == b'[' {
            if let Some(link) = parse_inline_markdown_link(&segment[i..]) {
                if let Some(path) = extract_stampable_link_path(link.dest_unwrapped, false) {
                    if let Some(target_id) = provenance.resolve_unique_target(&path) {
                        if let Some(uri) = format_target_file_uri(target_id, &path) {
                            out.push_str(link.label_slice);
                            out.push('(');
                            out.push_str(&uri);
                            out.push_str(link.title_suffix);
                            out.push(')');
                            i += link.total_len;
                            continue;
                        }
                    }
                }
                let _ = link.dest_raw;
                out.push_str(&segment[i..i + link.total_len]);
                i += link.total_len;
                continue;
            }
        }
        // Standalone inline code `/path/to/file`
        if bytes[i] == b'`' {
            let tick_len = bytes[i..].iter().take_while(|&&b| b == b'`').count();
            if let Some(end) = skip_inline_code_end(bytes, i) {
                let inner = &segment[i + tick_len..end - tick_len];
                if tick_len == 1 && !inner.contains('\n') && !inner.contains('\r') {
                    if let Some(path) = extract_stampable_link_path(inner, true) {
                        if let Some(target_id) = provenance.resolve_unique_target(&path) {
                            if let Some(uri) = format_target_file_uri(target_id, &path) {
                                out.push('[');
                                out.push_str(&segment[i..end]);
                                out.push_str("](");
                                out.push_str(&uri);
                                out.push(')');
                                i = end;
                                continue;
                            }
                        }
                    }
                }
                out.push_str(&segment[i..end]);
                i = end;
                continue;
            } else {
                out.push_str(&segment[i..i + tick_len]);
                i += tick_len;
                continue;
            }
        }
        // Skip complete http/https/mailto/morphz URLs so path substrings inside URLs are never rewritten
        let rest = &segment[i..];
        let at_left_boundary = i == 0
            || segment[..i]
                .chars()
                .next_back()
                .is_some_and(is_plain_boundary_char);
        if at_left_boundary
            && (rest.starts_with("http://")
                || rest.starts_with("https://")
                || rest.starts_with("mailto:")
                || rest.starts_with("morphz://"))
        {
            let url_len = scan_plain_token_len(rest, false);
            if url_len > 0 {
                out.push_str(&rest[..url_len]);
                i += url_len;
                continue;
            }
        }
        // Plain-text absolute file path (e.g. /workspace/xiaoyu-page.html without backticks or []())
        if at_left_boundary
            && (rest.starts_with("file:///")
                || (bytes[i] == b'/'
                    && bytes
                        .get(i + 1)
                        .is_some_and(|&b| !b.is_ascii_whitespace() && b != b'/'))
                || is_windows_drive_path(rest))
        {
            let cand_len = scan_plain_token_len(rest, true);
            if cand_len > 1 {
                let raw_cand = &rest[..cand_len];
                if let Some(lookup_path) = extract_stampable_link_path(raw_cand, true) {
                    let is_valid_posix_depth = !is_posix_abs_path(&lookup_path)
                        || lookup_path
                            .trim_start_matches('/')
                            .split('/')
                            .filter(|s| !s.is_empty())
                            .count()
                            >= 2;
                    if is_valid_posix_depth
                        && !lookup_path.ends_with('/')
                        && !lookup_path.ends_with('\\')
                        && (provenance.has_exact_path(&lookup_path)
                            || has_file_extension(&lookup_path))
                    {
                        if let Some(target_id) = provenance.resolve_unique_target(&lookup_path) {
                            if let Some(uri) = format_target_file_uri(target_id, &lookup_path) {
                                out.push('[');
                                out.push_str(raw_cand);
                                out.push_str("](");
                                out.push_str(&uri);
                                out.push(')');
                                i += cand_len;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        let ch_len = segment[i..].chars().next().map(char::len_utf8).unwrap_or(1);
        out.push_str(&segment[i..i + ch_len]);
        i += ch_len;
    }
}

/// Automatically stamp bare file links and inline-code file paths in a Markdown
/// reply with canonical `morphz://file/<target_id>?path=...` URIs whenever
/// deterministic Job provenance identifies one unique Execution Target.
///
/// Fenced code blocks, already-qualified URLs/URIs, images, and paths shared
/// across multiple candidate targets are left strictly untouched.
pub(crate) fn stamp_reply_file_links(markdown: &str, provenance: &FileTargetProvenance) -> String {
    if markdown.is_empty() || !markdown_has_candidate_file_reference(markdown) {
        return markdown.to_string();
    }

    let mut out = String::with_capacity(markdown.len() + 64);
    let mut prose_start = 0usize;
    let mut fence: Option<(u8, usize)> = None;
    let mut cursor = 0usize;

    for raw_line in markdown.split_inclusive('\n') {
        let line_no_nl = raw_line.trim_end_matches(&['\n', '\r'][..]);
        if let Some((f_ch, f_len)) = fence {
            if is_fence_close(line_no_nl, f_ch, f_len) {
                fence = None;
                out.push_str(raw_line);
                prose_start = cursor + raw_line.len();
            } else {
                out.push_str(raw_line);
            }
        } else if let Some((f_ch, f_len)) = parse_fence_open(line_no_nl) {
            if prose_start < cursor {
                stamp_prose_segment(&markdown[prose_start..cursor], provenance, &mut out);
            }
            out.push_str(raw_line);
            fence = Some((f_ch, f_len));
            prose_start = cursor + raw_line.len();
        }
        cursor += raw_line.len();
    }

    if fence.is_none() && prose_start < markdown.len() {
        stamp_prose_segment(&markdown[prose_start..], provenance, &mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::execution_target::DEFAULT_EXECUTION_TARGET_ID;
    use crate::memory::{ExecutionJobStatus, ExecutionRetrySafety, ExecutionTargetKind};
    use chrono::Utc;
    use serde_json::json;

    fn test_target(
        id: &str,
        name: &str,
        root: Option<&str>,
        platform: Option<&str>,
    ) -> ExecutionTargetRecord {
        ExecutionTargetRecord {
            id: id.to_string(),
            revision: 1,
            owner_principal_id: Some("p-1".to_string()),
            provider_node_id: Some(format!("node-{id}")),
            kind: ExecutionTargetKind::EdgeNode,
            name: name.to_string(),
            status: ExecutionTargetStatus::Online,
            platform: platform.map(str::to_string),
            workspace_root: root.map(str::to_string),
            capabilities: vec!["read".to_string(), "write".to_string(), "exec".to_string()],
            metadata: json!({}),
            policy_digest: "digest".to_string(),
            created_at: Utc::now(),
            updated_at: Utc::now(),
            last_seen_at: Some(Utc::now()),
        }
    }

    #[test]
    fn pinned_links_keep_the_historical_target_and_its_workspace_boundary() {
        let mut target = test_target("target-n1", "Node 1", Some("/workspace/n1"), Some("linux"));
        target.status = ExecutionTargetStatus::Offline;
        let provenance = FileTargetProvenance::from_pinned_target(&target);
        for path in ["out.md", "/workspace/n1/out.md"] {
            assert_eq!(provenance.resolve_unique_target(path), Some("target-n1"));
        }
        for path in ["/workspace/n2/out.md", "/workspace/n10/out.md", "~/out.md"] {
            assert_eq!(provenance.resolve_unique_target(path), None);
        }
        target.workspace_root = None;
        assert_eq!(
            FileTargetProvenance::from_pinned_target(&target).resolve_unique_target("/out.md"),
            None
        );
        target.status = ExecutionTargetStatus::Disabled;
        assert_eq!(
            FileTargetProvenance::from_pinned_target(&target).resolve_unique_target("out.md"),
            None
        );
    }

    fn test_job(
        id: &str,
        target_id: &str,
        tool_name: &str,
        request: serde_json::Value,
    ) -> ExecutionJobRecord {
        ExecutionJobRecord {
            id: id.to_string(),
            revision: 1,
            activation_id: "act-1".to_string(),
            thread_id: "thread-1".to_string(),
            agent_id: "agent-1".to_string(),
            context_id: "ctx-1".to_string(),
            session_id: "sess-1".to_string(),
            initiating_principal_id: Some("p-1".to_string()),
            target_id: target_id.to_string(),
            tool_call_id: format!("call-{id}"),
            tool_name: tool_name.to_string(),
            request,
            status: ExecutionJobStatus::Succeeded,
            retry_safety: ExecutionRetrySafety::Idempotent,
            claimed_by: None,
            claim_token: None,
            lease_expires_at: None,
            heartbeat_at: None,
            approval_ref: None,
            side_effect_started_at: None,
            cancel_requested_at: None,
            cancel_reason: None,
            progress_ref: None,
            checkpoint_generation: None,
            checkpoint_due_at: None,
            result_event_id: None,
            result_refs: Vec::new(),
            error: None,
            exit_code: Some(0),
            created_at: Utc::now(),
            started_at: None,
            updated_at: Utc::now(),
            finished_at: None,
        }
    }

    #[test]
    fn stamps_three_different_targets_in_one_reply_for_links_and_inline_code() {
        let targets = vec![
            test_target(
                "target-sandbox",
                "Cloud Sandbox",
                Some("/workspace"),
                Some("linux"),
            ),
            test_target(
                "target-mini-m4",
                "mini-m4.local",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
            test_target(
                "target-mini-m2",
                "mini-m2",
                Some("/Users/runner"),
                Some("darwin"),
            ),
        ];
        let turn_jobs = vec![
            test_job(
                "j1",
                "target-sandbox",
                "write",
                json!({ "path": "/workspace/小雨的便签-20261210.txt" }),
            ),
            test_job(
                "j2",
                "target-mini-m4",
                "exec",
                json!({ "command": "python3 gen.py > '/Users/shafreeck/Desktop/Report (v2).pdf'" }),
            ),
            test_job(
                "j3",
                "target-mini-m2",
                "read",
                json!({ "path": "logs/build.log" }),
            ),
        ];
        let provenance = FileTargetProvenance::from_targets_and_jobs(&targets, &turn_jobs, &[]);

        let reply = concat!(
            "- 云端便签：`/workspace/小雨的便签-20261210.txt`\n",
            "- 本机报告：[打开报告](/Users/shafreeck/Desktop/Report%20(v2).pdf \"PDF\")\n",
            "- 从机日志：[build.log](logs/build.log)\n",
        );
        let stamped = stamp_reply_file_links(reply, &provenance);

        assert!(stamped.contains("[`/workspace/小雨的便签-20261210.txt`](morphz://file/target-sandbox?path=%2Fworkspace%2F%E5%B0%8F%E9%9B%A8%E7%9A%84%E4%BE%BF%E7%AD%BE-20261210.txt)"));
        assert!(stamped.contains("[打开报告](morphz://file/target-mini-m4?path=%2FUsers%2Fshafreeck%2FDesktop%2FReport%20%28v2%29.pdf \"PDF\")"));
        assert!(stamped.contains("[build.log](morphz://file/target-mini-m2?path=logs%2Fbuild.log)"));

        let parsed = parse_target_file_uri(
            "morphz://file/target-mini-m4?path=%2FUsers%2Fshafreeck%2FDesktop%2FReport%20%28v2%29.pdf",
        )
        .unwrap();
        assert_eq!(parsed.target_id, "target-mini-m4");
        assert_eq!(parsed.path, "/Users/shafreeck/Desktop/Report (v2).pdf");
    }

    #[test]
    fn preserves_fences_images_existing_uris_and_ambiguous_multi_host_paths() {
        let targets = vec![
            test_target(
                "target-m4",
                "mini-m4",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
            test_target(
                "target-m2",
                "mini-m2",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
        ];
        let turn_jobs = vec![
            test_job(
                "j1",
                "target-m4",
                "write",
                json!({ "path": "/tmp/shared.txt" }),
            ),
            test_job(
                "j2",
                "target-m2",
                "write",
                json!({ "path": "/tmp/shared.txt" }),
            ),
            test_job(
                "j3",
                "target-m4",
                "write",
                json!({ "path": "/tmp/only-m4.txt" }),
            ),
        ];
        let provenance = FileTargetProvenance::from_targets_and_jobs(&targets, &turn_jobs, &[]);

        let reply = concat!(
            "Shared: `/tmp/shared.txt`\n",
            "Mac path without job: `/Users/shafreeck/Desktop/ambiguous.png`\n",
            "Explicit: `/tmp/only-m4.txt`\n",
            "Inline in link: [`/tmp/only-m4.txt`](https://example.com)\n",
            "Image: ![shot](/tmp/only-m4.txt)\n",
            "Existing: [keep](morphz://file/target-m2?path=%2Ftmp%2Fonly-m4.txt)\n",
            "```sh\n",
            "cat `/tmp/only-m4.txt`\n",
            "[dont](/tmp/only-m4.txt)\n",
            "```\n",
        );
        let stamped = stamp_reply_file_links(reply, &provenance);
        assert!(stamped.contains("Shared: `/tmp/shared.txt`\n"));
        assert!(
            stamped.contains("Mac path without job: `/Users/shafreeck/Desktop/ambiguous.png`\n")
        );
        assert!(stamped.contains(
            "Explicit: [`/tmp/only-m4.txt`](morphz://file/target-m4?path=%2Ftmp%2Fonly-m4.txt)\n"
        ));
        assert!(stamped.contains("Inline in link: [`/tmp/only-m4.txt`](https://example.com)\n"));
        assert!(stamped.contains("Image: ![shot](/tmp/only-m4.txt)\n"));
        assert!(stamped
            .contains("Existing: [keep](morphz://file/target-m2?path=%2Ftmp%2Fonly-m4.txt)\n"));
        assert!(stamped.contains("```sh\ncat `/tmp/only-m4.txt`\n[dont](/tmp/only-m4.txt)\n```"));
    }

    #[test]
    fn unique_workspace_root_beats_single_other_turn_target() {
        let targets = vec![
            test_target(
                "target-sandbox",
                "Cloud Sandbox",
                Some("/workspace"),
                Some("linux"),
            ),
            test_target(
                "target-m4",
                "mini-m4",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
            test_target(DEFAULT_EXECUTION_TARGET_ID, "Host", None, Some("linux")),
        ];
        // Even if only mini-m4 ran a command this turn, /workspace/foo.txt belongs to Cloud Sandbox.
        let turn_jobs = vec![test_job(
            "j1",
            "target-m4",
            "exec",
            json!({ "command": "ls -la ~/Desktop/report.txt" }),
        )];
        let provenance = FileTargetProvenance::from_targets_and_jobs(&targets, &turn_jobs, &[]);
        assert_eq!(
            provenance.resolve_unique_target("/workspace/小雨的便签-20261210.txt"),
            Some("target-sandbox")
        );
        assert_eq!(
            provenance.resolve_unique_target("~/Desktop/report.txt"),
            Some("target-m4")
        );
        // Script output created on mini-m4 in /tmp (not matching /workspace) still routes to single turn target
        assert_eq!(
            provenance.resolve_unique_target("/tmp/script-output.csv"),
            Some("target-m4")
        );
    }

    #[test]
    fn recent_jobs_disambiguate_when_no_turn_jobs_and_shared_home() {
        let targets = vec![
            test_target(
                "target-m4",
                "mini-m4",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
            test_target(
                "target-m2",
                "mini-m2",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
        ];
        let recent_jobs = vec![test_job(
            "j-old",
            "target-m2",
            "write",
            json!({ "path": "/Users/shafreeck/Desktop/m2.txt" }),
        )];
        let provenance = FileTargetProvenance::from_targets_and_jobs(&targets, &[], &recent_jobs);
        assert_eq!(
            provenance.resolve_unique_target("/Users/shafreeck/Desktop/m2.txt"),
            Some("target-m2")
        );
        assert_eq!(
            provenance.resolve_unique_target("/Users/shafreeck/Desktop/unknown.txt"),
            None
        );
    }

    #[test]
    fn stamps_plain_text_absolute_paths_and_skips_urls_ratios_and_ambiguous_paths() {
        let targets = vec![
            test_target(
                "target-sandbox",
                "Cloud Sandbox",
                Some("/workspace"),
                Some("linux"),
            ),
            test_target(
                "target-m4",
                "mini-m4",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
            test_target(
                "target-m2",
                "mini-m2",
                Some("/Users/shafreeck"),
                Some("darwin"),
            ),
        ];
        let turn_jobs = vec![
            test_job(
                "j1",
                "target-sandbox",
                "write",
                json!({ "path": "/workspace/xiaoyu-page.html" }),
            ),
            test_job(
                "j2",
                "target-sandbox",
                "write",
                json!({ "path": "/workspace/Makefile" }),
            ),
            test_job(
                "j3",
                "target-m4",
                "write",
                json!({ "path": "/tmp/out.pdf" }),
            ),
        ];
        let provenance = FileTargetProvenance::from_targets_and_jobs(&targets, &turn_jobs, &[]);

        let reply = concat!(
            "哥哥，HTML 建好了 👇\n\n",
            "/workspace/xiaoyu-page.html\n",
            "位置：/workspace/小雨的便签-20261210.txt。\n",
            "构建文件 /workspace/Makefile 与 (/tmp/out.pdf)\n",
            "网址 https://example.com/workspace/xiaoyu-page.html 不应该被改写\n",
            "比例 HTTP/2、A/B 测试、2026/12/10、/api/v1/data.json 也不变\n",
            "多节点共享无记录：/Users/shafreeck/Desktop/ambiguous.png\n",
        );
        let stamped = stamp_reply_file_links(reply, &provenance);

        assert!(stamped.contains(
            "\n[/workspace/xiaoyu-page.html](morphz://file/target-sandbox?path=%2Fworkspace%2Fxiaoyu-page.html)\n"
        ));
        assert!(stamped.contains(
            "位置：[/workspace/小雨的便签-20261210.txt](morphz://file/target-sandbox?path=%2Fworkspace%2F%E5%B0%8F%E9%9B%A8%E7%9A%84%E4%BE%BF%E7%AD%BE-20261210.txt)。\n"
        ));
        assert!(stamped.contains(
            "构建文件 [/workspace/Makefile](morphz://file/target-sandbox?path=%2Fworkspace%2FMakefile) 与 ([/tmp/out.pdf](morphz://file/target-m4?path=%2Ftmp%2Fout.pdf))\n"
        ));
        assert!(
            stamped.contains("网址 https://example.com/workspace/xiaoyu-page.html 不应该被改写\n")
        );
        assert!(stamped.contains("比例 HTTP/2、A/B 测试、2026/12/10、/api/v1/data.json 也不变\n"));
        assert!(stamped.contains("多节点共享无记录：/Users/shafreeck/Desktop/ambiguous.png\n"));
    }

    #[test]
    fn online_target_beats_offline_revoked_legacy_target_with_same_workspace_root() {
        let mut offline_old_sandbox = test_target(
            "target-old-revoked",
            "Old Sandbox",
            Some("/workspace"),
            Some("linux"),
        );
        offline_old_sandbox.status = ExecutionTargetStatus::Offline;
        let targets = vec![
            offline_old_sandbox,
            test_target(
                "target-sandbox-live",
                "Cloud Sandbox",
                Some("/workspace"),
                Some("linux"),
            ),
            test_target(
                "target-m4",
                "mini-m4",
                Some("/Users/shafreeck/.morphz/workspace"),
                Some("darwin"),
            ),
        ];
        let provenance = FileTargetProvenance::from_targets_and_jobs(&targets, &[], &[]);
        assert_eq!(
            provenance.resolve_unique_target("/workspace/hello-from-morphz.txt"),
            Some("target-sandbox-live")
        );
    }
}
