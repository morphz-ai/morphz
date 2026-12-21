//! On-demand native file resolution and read-only byte proxy for files
//! on a Session's authorized Execution Target (local or remote Edge Node).
use super::*;
use crate::artifact::{
    execution_arguments_from_transfer_request, ArtifactLocation, ArtifactOrigin,
    ArtifactOriginKind, ArtifactOverwritePolicy, ArtifactTransferError, ArtifactTransferReceipt,
    ArtifactTransferRequest, ArtifactTransferStageKind, ARTIFACT_TRANSFER_TOOL_NAME,
};
use crate::execution_target::{
    attach_edge_artifact_data_channel, edge_artifact_transfer_route_from_job,
    ArtifactTransferRouteSnapshot, EdgeArtifactDataChannel, EdgeArtifactDataDirection,
    EdgeArtifactPayloadKind, ExecutionRouteSnapshot, DEFAULT_EXECUTION_TARGET_ID,
    EDGE_APPROVAL_WAIT_CLAIMED_BY,
};
use crate::memory::{
    EdgeCommandStatus, ExecutionJobStatus, ExecutionNodeStatus, ExecutionTargetKind,
    ExecutionTargetRecord, ExecutionTargetStatus, NewArtifactTransferExecution, NewEdgeCommand,
    NewThread, NewThreadActivation, SessionFileSourceScope, ThreadKind, ThreadLifecycle,
    ThreadSupervision,
};
use crate::permission::{FilesystemAccess, PathDecision, PermissionProfile};
use crate::sdk::{SdkError, SdkErrorCode};
use sha2::{Digest, Sha256};
use std::io::Read as _;
use std::path::{Component, Path};
use std::sync::atomic::Ordering;

fn internal_error(error: impl std::fmt::Display) -> SdkError {
    SdkError::new(SdkErrorCode::Internal, error.to_string())
}

pub const MAX_SESSION_TARGET_FILE_BYTES: u64 = 32 * 1024 * 1024;
const STREAM_PROXY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);
const EDGE_FILE_PROXY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(25);
const EDGE_FILE_PROXY_POLL_STEP: std::time::Duration = std::time::Duration::from_millis(200);

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SessionTargetFileRead {
    /// Regular file on the authorized execution node; no directory listing.
    pub path: String,
    /// Optional explicit target, which must match any supplied Thread source.
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub root_turn_id: Option<String>,
    /// Explicit byte budget (also honored for streams). Buffered reads are capped at 32 MiB.
    #[serde(default)]
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct SessionTargetFileBytes<T = Vec<u8>> {
    pub name: String,
    pub resolved_path: String,
    pub media_type: String,
    pub sha256: String,
    pub size_bytes: usize,
    pub target_id: String,
    pub target_name: String,
    pub bytes: T,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "lowercase")]
pub enum SessionTargetEntryKind {
    File,
    Directory,
}

/// An authorized native-open receipt. A connected Desktop Edge must resolve
/// the requested path inside its own workspace. It never uses a server path.
#[derive(Debug, serde::Serialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SessionTargetFileLocation {
    #[serde(rename_all = "camelCase")]
    LocalPath {
        target_id: String,
        resolved_path: String,
        /// Decimal values preserve the full precision of filesystem metadata across JS.
        size_bytes: String,
        modified_ns: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        unix_identity: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        entry_kind: Option<SessionTargetEntryKind>,
    },
    #[serde(rename_all = "camelCase")]
    EdgePath {
        target_id: String,
        resolved_path: String,
    },
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum FileDeliveryMode {
    Buffered,
    Stream,
    LocationOnly,
}

#[derive(Debug)]
pub enum SessionTargetFileDelivery {
    Bytes(SessionTargetFileBytes),
    Stream(SessionTargetFileBytes<std::fs::File>),
    Location(SessionTargetFileLocation),
}

impl<T> SessionTargetFileBytes<T> {
    pub(crate) fn map_body<B>(self, f: impl FnOnce(T) -> B) -> SessionTargetFileBytes<B> {
        SessionTargetFileBytes {
            name: self.name,
            resolved_path: self.resolved_path,
            media_type: self.media_type,
            sha256: self.sha256,
            size_bytes: self.size_bytes,
            target_id: self.target_id,
            target_name: self.target_name,
            bytes: f(self.bytes),
        }
    }
}

// Pin the authorized descriptor, never reopen a path during download. Edge
// uploads already have a verified digest. Local files need a bounded-memory
// first pass to supply the same receipt before writing HTTP headers.
fn open_stream(
    path: &Path,
    budget: Option<u64>,
    receipt: Option<&ArtifactTransferReceipt>,
) -> Result<(std::fs::File, usize, String), SdkError> {
    use std::io::Seek;
    let (mut file, meta) = open_regular_file(path)?;
    if budget.is_some_and(|max| meta.len() > max) {
        return Err(SdkError::new(
            SdkErrorCode::ResourceExhausted,
            "文件超过请求指定的字节预算。",
        ));
    }
    let size = usize::try_from(meta.len()).map_err(internal_error)?;
    let mismatch = || SdkError::new(SdkErrorCode::Conflict, "文件长度或校验摘要不匹配，请重试。");
    let digest = if let Some(receipt) = receipt {
        let digest = receipt
            .source
            .content_digest
            .as_deref()
            .and_then(|s| s.strip_prefix("sha256:"))
            .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
            .ok_or_else(mismatch)?;
        if receipt.source.size_bytes != Some(meta.len())
            || receipt.bytes_transferred != meta.len()
            || (size == 0 && digest != format!("{:x}", Sha256::digest([])))
        {
            return Err(mismatch());
        }
        digest.to_ascii_lowercase()
    } else {
        let mut hash = Sha256::new();
        if std::io::copy(
            &mut std::io::Read::by_ref(&mut file).take(meta.len()),
            &mut hash,
        )
        .map_err(map_io_error)?
            != meta.len()
        {
            return Err(mismatch());
        }
        file.rewind().map_err(map_io_error)?;
        format!("{:x}", hash.finalize())
    };
    Ok((file, size, digest))
}

impl SessionTargetFileBytes<std::fs::File> {
    pub(crate) fn into_chunks(
        self,
    ) -> SessionTargetFileBytes<impl futures_util::Stream<Item = std::io::Result<Vec<u8>>>> {
        let expected = self.sha256.clone();
        let size = self.size_bytes;
        self.map_body(|file| {
            futures_util::stream::try_unfold(
                (
                    tokio::fs::File::from_std(file),
                    Sha256::new(),
                    size,
                    expected,
                ),
                move |(mut file, mut hash, remaining, expected)| async move {
                    use tokio::io::AsyncReadExt;
                    if remaining == 0 {
                        return Ok(None);
                    }
                    let mut chunk = vec![0; remaining.min(128 * 1024)];
                    file.read_exact(&mut chunk).await?;
                    hash.update(&chunk);
                    let left = remaining - chunk.len();
                    // Withhold the final chunk on corruption so a Content-Length
                    // client cannot silently save an incomplete or changed file.
                    if left == 0
                        && (file.metadata().await?.len() != size as u64
                            || format!("{:x}", hash.finalize_reset()) != expected)
                    {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "文件在传输过程中发生变更。",
                        ));
                    }
                    Ok(Some((chunk, (file, hash, left, expected))))
                },
            )
        })
    }
}

// A disconnected HTTP reader must not leave its private transfer running.
struct PendingFileProxy {
    runtime: MorphzRuntime,
    job_id: String,
    claim: String,
    request: Option<ArtifactTransferRequest>,
}
impl Drop for PendingFileProxy {
    fn drop(&mut self) {
        if let Some(request) = self.request.take() {
            let runtime = self.runtime.clone();
            let job = self.job_id.clone();
            let claim = self.claim.clone();
            tokio::spawn(async move {
                let _ = runtime.inner.store.request_edge_command_cancel(&job).await;
                runtime
                    .finalize_file_proxy_job(
                        &job,
                        &claim,
                        &request,
                        Err((ExecutionJobStatus::Cancelled, "文件传输已取消。".into())),
                    )
                    .await;
            });
        }
    }
}

fn validate_requested_path(raw: &str) -> Result<String, SdkError> {
    validate_requested_path_for_delivery(raw, false)
}

fn validate_requested_path_for_delivery(raw: &str, allow_directory: bool) -> Result<String, SdkError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "文件路径不能为空且长度不能超过 4096 字节。",
        ));
    }
    if trimmed.chars().any(|ch| ch == '\0' || ch.is_control()) {
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "文件路径包含非法控制字符。",
        ));
    }
    let has_trailing_sep = trimmed.ends_with('/') || trimmed.ends_with('\\');
    if has_trailing_sep && !allow_directory {
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "暂不支持直接打开目录，请指定具体文件路径。",
        ));
    }
    let is_windows_abs = trimmed.len() >= 3
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
        && matches!(trimmed.as_bytes()[2], b'\\' | b'/');
    if trimmed.starts_with("~/") {
        if trimmed.starts_with("~//") || trimmed.contains('\\') {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "主目录文件路径格式无效。",
            ));
        }
        let rest = &trimmed[2..];
        let stripped = if allow_directory {
            rest.strip_suffix('/').unwrap_or(rest)
        } else {
            rest
        };
        if stripped.is_empty()
            || stripped.ends_with('/')
            || Path::new(stripped)
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "主目录文件路径格式无效或包含非法路径段。",
            ));
        }
    } else if trimmed.starts_with('/') || is_windows_abs {
        if trimmed.starts_with("//") {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "不支持远程共享路径。",
            ));
        }
        if allow_directory && (trimmed == "/" || (is_windows_abs && trimmed.len() == 3)) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "不支持直接打开根目录，请指定具体文件夹。",
            ));
        }
    } else {
        if trimmed.contains('\\') || trimmed.starts_with("//") {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "相对文件路径格式无效。",
            ));
        }
        let stripped = if allow_directory {
            trimmed.strip_suffix('/').unwrap_or(trimmed)
        } else {
            trimmed
        };
        let parsed = Path::new(stripped);
        if stripped.is_empty()
            || parsed.is_absolute()
            || parsed.components().any(|part| {
                matches!(
                    part,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "相对文件路径不能包含 '..'。",
            ));
        }
    }
    Ok(trimmed.to_string())
}

fn target_is_proxy_unusable(target: &ExecutionTargetRecord) -> bool {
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

fn file_scope_id(value: Option<&str>) -> Result<Option<&str>, SdkError> {
    if value.is_some_and(|id| {
        id.is_empty() || id.len() > 512 || id.trim() != id || id.chars().any(char::is_control)
    }) {
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "文件来源标识无效。",
        ));
    }
    Ok(value)
}

fn normalize_target_display_name(
    target: &ExecutionTargetRecord,
    node_name: Option<&str>,
) -> String {
    if let Some(name) = node_name.map(str::trim).filter(|s| !s.is_empty()) {
        if name == "Cloud Sandbox" {
            return "Cloud Sandbox".to_string();
        }
        if name != "Edge Workspace" && name != target.id {
            return name.to_string();
        }
    }
    let trimmed = target.name.trim();
    if target.workspace_root.as_deref() == Some("/workspace")
        && trimmed.len() >= 12
        && trimmed.len() <= 64
        && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return "Cloud Sandbox".to_string();
    }
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    target.id.clone()
}

fn infer_media_type(file_name: &str) -> &'static str {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("md" | "markdown") => "text/markdown; charset=utf-8",
        Some("txt" | "log" | "csv" | "tsv" | "ini" | "conf" | "toml" | "env") => {
            "text/plain; charset=utf-8"
        }
        Some("json") => "application/json; charset=utf-8",
        Some("yaml" | "yml") => "text/yaml; charset=utf-8",
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some(
            "ts" | "tsx" | "jsx" | "py" | "rs" | "go" | "java" | "c" | "cpp" | "h" | "hpp" | "sh"
            | "sql" | "xml",
        ) => "text/plain; charset=utf-8",
        Some("pdf") => "application/pdf",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("m4a") => "audio/mp4",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

fn file_name_from_path(path: &str, fallback: &str) -> String {
    let normalized = path.replace('\\', "/");
    normalized
        .rsplit('/')
        .find(|part| !part.is_empty())
        .filter(|part| *part != "." && *part != "..")
        .unwrap_or(fallback)
        .to_string()
}

fn new_file_proxy_transfer_id() -> String {
    let seq = RUNTIME_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut random = [0_u8; 12];
    let nonce = if getrandom::fill(&mut random).is_ok() {
        random
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    } else {
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap_or_default()
            .to_string()
    };
    format!("file-proxy:{nonce}:{seq}")
}

fn resolve_user_home_dir() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    let raw = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    #[cfg(not(windows))]
    let raw = std::env::var_os("HOME");
    raw.map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
}

fn authorized_local_file_path(
    profile: &PermissionProfile,
    raw_path: &str,
    target_workspace_root: Option<&str>,
) -> Result<std::path::PathBuf, SdkError> {
    authorized_local_file_path_with_home(
        profile,
        raw_path,
        target_workspace_root,
        resolve_user_home_dir().as_deref(),
    )
}

fn authorized_local_file_path_with_home(
    profile: &PermissionProfile,
    raw_path: &str,
    target_workspace_root: Option<&str>,
    home_dir: Option<&Path>,
) -> Result<std::path::PathBuf, SdkError> {
    let normalized = {
        let is_windows_root = raw_path.len() == 3
            && raw_path.as_bytes()[0].is_ascii_alphabetic()
            && raw_path.as_bytes()[1] == b':'
            && matches!(raw_path.as_bytes()[2], b'\\' | b'/');
        if raw_path != "/" && !is_windows_root {
            raw_path
                .strip_suffix('/')
                .or_else(|| raw_path.strip_suffix('\\'))
                .unwrap_or(raw_path)
        } else {
            raw_path
        }
    };
    let candidate = if let Some(rest) = normalized.strip_prefix("~/") {
        let home = home_dir
            .filter(|path| path.is_absolute())
            .ok_or_else(|| SdkError::new(SdkErrorCode::Unavailable, "无法解析当前用户主目录。"))?;
        home.join(rest)
    } else {
        let p = Path::new(normalized);
        if p.is_absolute() {
            p.to_path_buf()
        } else if let Some(root) = target_workspace_root.filter(|s| !s.trim().is_empty()) {
            Path::new(root).join(p)
        } else {
            profile.workspace_root.join(p)
        }
    };
    let enforced_profile = profile.clone().with_enforce_protected_paths(true);
    let permitted = match enforced_profile
        .inspect_path(&candidate.to_string_lossy(), FilesystemAccess::Read)
        .map_err(|e| SdkError::new(SdkErrorCode::Forbidden, e.to_string()))?
    {
        PathDecision::Allowed(path) => path,
        PathDecision::Denied(reason) => {
            return Err(SdkError::new(SdkErrorCode::Forbidden, reason.to_string()));
        }
        PathDecision::NeedsApproval { .. } => {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "该文件路径不在当前会话已授权的读取范围内。",
            ));
        }
    };
    // Open only the authorized canonical path via directory handles. A
    // changed path fails closed instead of following a new directory alias.
    if std::fs::symlink_metadata(&permitted)
        .map_err(map_io_error)?
        .file_type()
        .is_symlink()
    {
        return Err(SdkError::new(
            SdkErrorCode::Forbidden,
            "不允许直接打开符号链接。",
        ));
    }
    let resolved = std::fs::canonicalize(&permitted).map_err(map_io_error)?;
    if !enforced_profile.path_allowed(&resolved, FilesystemAccess::Read)
        || std::fs::canonicalize(&resolved).map_err(map_io_error)? != resolved
    {
        return Err(SdkError::new(
            SdkErrorCode::Forbidden,
            "该文件路径不在当前会话已授权的读取范围内。",
        ));
    }
    Ok(resolved)
}

fn local_file_location(
    path: &Path,
    target_id: String,
    allow_directory: bool,
) -> Result<SessionTargetFileLocation, SdkError> {
    // Use the same descriptor-based no-follow checks as the byte proxy. No
    // read, digest, staging, or allocation proportional to the file size.
    let (_file, meta) = open_local_entry(path, allow_directory)?;
    #[cfg(unix)]
    let unix_identity = {
        use std::os::unix::fs::MetadataExt;
        Some(format!(
            "{}:{}:{}",
            meta.dev(),
            meta.ino(),
            i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec())
        ))
    };
    #[cfg(windows)]
    let unix_identity = None;
    let modified_ns = match meta
        .modified()
        .map_err(map_io_error)?
        .duration_since(std::time::UNIX_EPOCH)
    {
        Ok(time) => time.as_nanos().to_string(),
        Err(error) => format!("-{}", error.duration().as_nanos()),
    };
    Ok(SessionTargetFileLocation::LocalPath {
        target_id,
        resolved_path: path.to_string_lossy().into_owned(),
        size_bytes: meta.len().to_string(),
        modified_ns,
        unix_identity,
        entry_kind: meta.is_dir().then_some(SessionTargetEntryKind::Directory),
    })
}

pub(crate) fn open_regular_file(
    path: &Path,
) -> Result<(std::fs::File, std::fs::Metadata), SdkError> {
    open_local_entry(path, false)
}

#[cfg(unix)]
fn open_local_entry(
    path: &Path,
    allow_directory: bool,
) -> Result<(std::fs::File, std::fs::Metadata), SdkError> {
    use nix::fcntl::{open, openat, OFlag};
    use nix::sys::stat::Mode;
    // Server stage paths may be relative or below a system alias; local
    // requests already passed the profile checks on a canonical path.
    let path = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir().map_err(map_io_error)?.join(path)
    };
    let parent = path
        .parent()
        .ok_or_else(|| SdkError::new(SdkErrorCode::InvalidArgument, "需要普通文件路径。"))?;
    let directory_flags =
        OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
    let mut directory =
        open(Path::new("/"), directory_flags, Mode::empty()).map_err(map_nix_open_error)?;
    for component in parent.components() {
        match component {
            Component::RootDir => (),
            Component::Normal(name) => {
                directory = openat(&directory, Path::new(name), directory_flags, Mode::empty())
                    .map_err(map_nix_open_error)?;
            }
            _ => {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "文件路径未规范化。",
                ));
            }
        }
    }
    let name = path
        .file_name()
        .ok_or_else(|| SdkError::new(SdkErrorCode::InvalidArgument, "需要普通文件路径。"))?;
    let fd = openat(
        &directory,
        Path::new(name),
        OFlag::O_RDONLY | OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK | OFlag::O_CLOEXEC,
        Mode::empty(),
    )
    .map_err(map_nix_open_error)?;
    let file = std::fs::File::from(fd);
    let before = file.metadata().map_err(map_io_error)?;
    if before.is_dir() {
        if allow_directory {
            return Ok((file, before));
        }
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "暂不支持直接打开目录，请指定具体文件路径。",
        ));
    }
    if !before.is_file() {
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "仅支持打开普通文件。",
        ));
    }
    Ok((file, before))
}

#[cfg(unix)]
fn read_regular_file_bytes(path: &Path, max_bytes: u64) -> Result<Vec<u8>, SdkError> {
    use std::os::unix::fs::MetadataExt;
    let (mut file, before) = open_regular_file(path)?;
    if before.len() > max_bytes {
        return Err(SdkError::new(
            SdkErrorCode::ResourceExhausted,
            format!(
                "文件超过单次传输上限（{} MiB）。",
                max_bytes / (1024 * 1024)
            ),
        ));
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    std::io::Read::by_ref(&mut file)
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(map_io_error)?;
    if bytes.len() as u64 > max_bytes {
        return Err(SdkError::new(
            SdkErrorCode::ResourceExhausted,
            format!(
                "文件超过单次传输上限（{} MiB）。",
                max_bytes / (1024 * 1024)
            ),
        ));
    }
    let after = file.metadata().map_err(map_io_error)?;
    if bytes.len() as u64 != before.len()
        || before.len() != after.len()
        || before.mtime() != after.mtime()
        || before.mtime_nsec() != after.mtime_nsec()
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
    {
        return Err(SdkError::new(
            SdkErrorCode::Conflict,
            "文件在读取过程中发生变更，请重试。",
        ));
    }
    Ok(bytes)
}

#[cfg(windows)]
fn open_local_entry(
    path: &Path,
    allow_directory: bool,
) -> Result<(std::fs::File, std::fs::Metadata), SdkError> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .map_err(map_io_error)?;
    let meta = file.metadata().map_err(map_io_error)?;
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(SdkError::new(
            SdkErrorCode::Forbidden,
            "不允许直接打开符号链接。",
        ));
    }
    if meta.is_dir() {
        if allow_directory {
            return Ok((file, meta));
        }
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "暂不支持直接打开目录，请指定具体文件路径。",
        ));
    }
    if !meta.is_file() {
        return Err(SdkError::new(
            SdkErrorCode::InvalidArgument,
            "仅支持打开普通文件。",
        ));
    }
    Ok((file, meta))
}

#[cfg(windows)]
fn read_regular_file_bytes(path: &Path, max_bytes: u64) -> Result<Vec<u8>, SdkError> {
    use std::os::windows::fs::MetadataExt;
    let (mut file, meta) = open_regular_file(path)?;
    if meta.len() > max_bytes {
        return Err(SdkError::new(
            SdkErrorCode::ResourceExhausted,
            format!(
                "文件超过单次传输上限（{} MiB）。",
                max_bytes / (1024 * 1024)
            ),
        ));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    (&mut file)
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(map_io_error)?;
    if bytes.len() as u64 > max_bytes {
        return Err(SdkError::new(
            SdkErrorCode::ResourceExhausted,
            format!(
                "文件超过单次传输上限（{} MiB）。",
                max_bytes / (1024 * 1024)
            ),
        ));
    }
    let after = file.metadata().map_err(map_io_error)?;
    if bytes.len() as u64 != meta.len()
        || meta.len() != after.len()
        || meta.last_write_time() != after.last_write_time()
    {
        return Err(SdkError::new(
            SdkErrorCode::Conflict,
            "文件在读取过程中发生变更，请重试。",
        ));
    }
    Ok(bytes)
}

#[cfg(unix)]
fn map_nix_open_error(err: nix::errno::Errno) -> SdkError {
    match err {
        nix::errno::Errno::ENOENT | nix::errno::Errno::ENOTDIR => {
            SdkError::new(SdkErrorCode::NotFound, "文件不存在或已被移动。")
        }
        nix::errno::Errno::EACCES | nix::errno::Errno::EPERM | nix::errno::Errno::ELOOP => {
            SdkError::new(
                SdkErrorCode::Forbidden,
                "无权访问该文件（权限不足或符号链接被拦截）。",
            )
        }
        nix::errno::Errno::EISDIR => SdkError::new(
            SdkErrorCode::InvalidArgument,
            "暂不支持直接打开目录，请指定具体文件路径。",
        ),
        other => SdkError::new(
            SdkErrorCode::Unavailable,
            format!("读取本地文件失败：{other}"),
        ),
    }
}

fn map_io_error(err: std::io::Error) -> SdkError {
    match err.kind() {
        std::io::ErrorKind::NotFound => {
            SdkError::new(SdkErrorCode::NotFound, "文件不存在或已被移动。")
        }
        std::io::ErrorKind::PermissionDenied => {
            SdkError::new(SdkErrorCode::Forbidden, "没有权限读取该文件。")
        }
        _ => SdkError::new(SdkErrorCode::Unavailable, format!("读取文件失败：{err}")),
    }
}

fn map_edge_transfer_error(message: &str) -> SdkError {
    let lower = message.to_ascii_lowercase();
    if lower.contains("exceeds") || lower.contains("too large") || lower.contains("payload") {
        return SdkError::new(
            SdkErrorCode::ResourceExhausted,
            format!("远程文件超过大小限制：{message}"),
        );
    }
    if lower.contains("no such file")
        || lower.contains("not found")
        || lower.contains("enoent")
        || lower.contains("does not exist")
    {
        return SdkError::new(
            SdkErrorCode::NotFound,
            "远程节点上未找到该文件，可能已被移动或删除。",
        );
    }
    if lower.contains("denied")
        || lower.contains("protected")
        || lower.contains("outside")
        || lower.contains("symlink")
        || lower.contains("escalat")
        || lower.contains("approval")
        || lower.contains("lock-workspace")
        || lower.contains("forbidden")
        || lower.contains("not readable")
    {
        return SdkError::new(
            SdkErrorCode::Forbidden,
            format!("无权读取远程节点上的该文件：{message}"),
        );
    }
    if lower.contains("directory") {
        return SdkError::new(
            SdkErrorCode::InvalidArgument,
            "暂不支持直接打开远端目录，请指定具体文件路径。",
        );
    }
    SdkError::new(
        SdkErrorCode::Unavailable,
        format!("从远程节点读取文件失败：{message}"),
    )
}

impl MorphzRuntime {
    async fn resolve_session_file_target(
        &self,
        principal_id: &str,
        session: &crate::memory::SessionRecord,
        request: &SessionTargetFileRead,
    ) -> Result<(ExecutionTargetRecord, String), SdkError> {
        let explicit_id = file_scope_id(request.target_id.as_deref())?;
        let source = SessionFileSourceScope {
            context_id: &session.context_id,
            session_id: &session.id,
            agent_id: &session.agent_id,
            principal_id,
            include_legacy_principal: principal_id == self.identity().principal_id,
            thread_id: file_scope_id(request.thread_id.as_deref())?,
            root_turn_id: file_scope_id(request.root_turn_id.as_deref())?,
        };
        let (scope_id, target_id) = if source.thread_id.is_some() || source.root_turn_id.is_some() {
            let (thread_id, pinned_id) = self
                .inner
                .store
                .session_file_source_target(&source)
                .await
                .map_err(internal_error)?
                .ok_or_else(|| {
                    SdkError::new(SdkErrorCode::NotFound, "找不到此对话中可访问的原始线程。")
                })?;
            let pinned_id = pinned_id.ok_or_else(|| {
                SdkError::new(SdkErrorCode::Unavailable, "原始线程尚未绑定执行节点。")
            })?;
            if explicit_id.is_some_and(|id| id != pinned_id) {
                return Err(SdkError::new(
                    SdkErrorCode::Conflict,
                    "指定的执行节点与原始线程不一致。",
                ));
            }
            (thread_id, pinned_id)
        } else {
            (
                session.id.clone(),
                explicit_id
                    .or(session.default_target_id.as_deref())
                    .unwrap_or(DEFAULT_EXECUTION_TARGET_ID)
                    .to_owned(),
            )
        };
        let target = self
            .inner
            .store
            .get_execution_target(&target_id)
            .await
            .map_err(internal_error)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "原执行节点已不存在。"))?;
        self.authorize_session_file_target(principal_id, session, &scope_id, &target)
            .await?;
        Ok((target, scope_id))
    }

    async fn authorize_session_file_target(
        &self,
        principal_id: &str,
        session: &crate::memory::SessionRecord,
        scope_id: &str,
        target: &ExecutionTargetRecord,
    ) -> Result<(), SdkError> {
        if target_is_proxy_unusable(target) {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "指定的执行节点已停用或不支持直接读取文件。",
            ));
        }
        self.inner
            .execution_targets
            .ensure_target_authorized(
                target,
                Some(principal_id),
                &session.agent_id,
                &session.context_id,
                scope_id,
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Forbidden, error.to_string()))
    }

    async fn verify_session_file_receipt(
        &self,
        principal_id: &str,
        session: &crate::memory::SessionRecord,
        scope_id: &str,
        target: &ExecutionTargetRecord,
    ) -> Result<(), SdkError> {
        if !self
            .verify_session_principal(&session.id, principal_id)
            .await
            .map_err(internal_error)?
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "当前用户无权访问该对话的文件。",
            ));
        }
        let current = self
            .inner
            .store
            .get_execution_target(&target.id)
            .await
            .map_err(internal_error)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "原执行节点已不存在。"))?;
        self.authorize_session_file_target(principal_id, session, scope_id, &current)
            .await?;
        if current.kind != target.kind
            || current.provider_node_id != target.provider_node_id
            || current.workspace_root != target.workspace_root
            || current.policy_digest != target.policy_digest
        {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "执行节点在读取过程中发生变更，请重试。",
            ));
        }
        Ok(())
    }

    async fn finalize_file_proxy_job(
        &self,
        job_id: &str,
        claim_token: &str,
        request: &ArtifactTransferRequest,
        outcome_result: Result<&str, (ExecutionJobStatus, String)>,
    ) {
        let _ = self.inner.artifact_transfer_stages.remove_job(job_id).await;
        let Ok(Some(job)) = self.inner.store.get_execution_job(job_id).await else {
            return;
        };
        if job.status.is_terminal() {
            return;
        }
        let (status_label, result_topic, text, outcome, terminal_status, terminal_lifecycle) =
            match outcome_result {
                Ok(text) => (
                    "success",
                    ARTIFACT_TRANSFER_COMPLETED_TOPIC,
                    text.to_string(),
                    JobOutcome::Succeeded {
                        result_event_id: Some(format!("output_{}", job.id)),
                        result_refs: vec![request.transfer_id.clone()],
                        exit_code: Some(0),
                    },
                    ThreadActivationStatus::Succeeded,
                    ThreadLifecycle::Completed,
                ),
                Err((ExecutionJobStatus::Cancelled, reason)) => (
                    "cancelled",
                    ARTIFACT_TRANSFER_CANCELLED_TOPIC,
                    reason.clone(),
                    JobOutcome::Cancelled {
                        result_event_id: Some(format!("output_{}", job.id)),
                        result_refs: vec![request.transfer_id.clone()],
                        reason: Some(reason),
                        exit_code: None,
                    },
                    ThreadActivationStatus::Cancelled,
                    ThreadLifecycle::Cancelled,
                ),
                Err((_, error)) => (
                    "failed",
                    ARTIFACT_TRANSFER_FAILED_TOPIC,
                    error.clone(),
                    JobOutcome::Failed {
                        result_event_id: Some(format!("output_{}", job.id)),
                        result_refs: vec![request.transfer_id.clone()],
                        error,
                        exit_code: None,
                    },
                    ThreadActivationStatus::Failed,
                    ThreadLifecycle::Failed,
                ),
            };
        let result_event_id = format!("output_{}", job.id);
        let mut payload = serde_json::Map::from_iter([
            ("context_id".to_string(), json!(job.context_id)),
            ("session_id".to_string(), json!(job.session_id)),
            ("thread_id".to_string(), json!(job.thread_id)),
            ("activation_id".to_string(), json!(job.activation_id)),
            ("tool_call_id".to_string(), json!(job.tool_call_id)),
            ("tool_name".to_string(), json!(job.tool_name)),
            ("target_id".to_string(), json!(job.target_id)),
            ("job_id".to_string(), json!(job.id)),
            ("transfer_id".to_string(), json!(request.transfer_id)),
            ("source".to_string(), json!(request.source)),
            ("destination".to_string(), json!(request.destination)),
            ("tool_status".to_string(), json!(status_label)),
            ("text".to_string(), json!(text)),
            ("wake_policy".to_string(), json!("none")),
        ]);
        if let Some(principal_id) = &job.initiating_principal_id {
            payload.insert("principal_id".to_string(), json!(principal_id));
        }
        let result_event = Event::new(
            result_event_id.clone(),
            "Runtime-ArtifactTransfer".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            result_topic.to_string(),
            payload,
        );
        let _ = self
            .inner
            .execution_jobs
            .finish_with_event(
                &job.id,
                job.revision,
                Some(claim_token),
                outcome,
                &result_event,
                false,
            )
            .await;
        self.close_artifact_transfer_scheduler_projection(
            &job,
            terminal_status,
            terminal_lifecycle,
            &text,
            &result_event_id,
        )
        .await;
    }

    pub async fn read_session_target_file(
        &self,
        principal_id: &str,
        session_id: &str,
        request: SessionTargetFileRead,
    ) -> Result<SessionTargetFileBytes, SdkError> {
        match self
            .prepare_session_target_file(principal_id, session_id, request, None)
            .await?
        {
            SessionTargetFileDelivery::Bytes(file) => Ok(file),
            SessionTargetFileDelivery::Location(_) | SessionTargetFileDelivery::Stream(_) => {
                Err(internal_error("expected file bytes"))
            }
        }
    }

    /// A native-open preference only affects delivery after the original
    /// source and permissions have been resolved. It never selects a target.
    pub async fn prepare_session_target_file(
        &self,
        principal_id: &str,
        session_id: &str,
        request: SessionTargetFileRead,
        local_open_target_id: Option<&str>,
    ) -> Result<SessionTargetFileDelivery, SdkError> {
        self.deliver_session_target_file(
            principal_id,
            session_id,
            request,
            local_open_target_id,
            FileDeliveryMode::Buffered,
        )
        .await
    }

    async fn deliver_session_attachment(
        &self,
        principal_id: &str,
        session: &crate::memory::SessionRecord,
        clean_uri: &str,
        request: &SessionTargetFileRead,
        mode: FileDeliveryMode,
    ) -> Result<SessionTargetFileDelivery, SdkError> {
        if crate::model_input::parse_attachment_uri(clean_uri).is_none() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "会话附件地址格式无效。",
            ));
        }
        if request.target_id.is_some() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "会话附件不支持指定执行节点。",
            ));
        }
        if mode == FileDeliveryMode::LocationOnly {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "附件保存在会话存储中，请直接预览或下载。",
            ));
        }
        let metadata = crate::model_input::context_attachment_metadata(
            self.inner.store.as_ref(),
            &session.context_id,
            Some(&session.id),
            Some(principal_id),
            clean_uri,
        )
        .await
        .map_err(|error| {
            let message = error.to_string();
            if message.starts_with("READ_FORBIDDEN:") {
                SdkError::new(SdkErrorCode::Forbidden, "当前用户无权访问该会话附件。")
            } else {
                SdkError::new(SdkErrorCode::NotFound, "未找到该会话附件。")
            }
        })?;
        let expected_sha256 = metadata
            .get("sha256")
            .and_then(serde_json::Value::as_str)
            .filter(|value| value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| SdkError::new(SdkErrorCode::Conflict, "会话附件缺少有效校验摘要。"))?
            .to_ascii_lowercase();
        let expected_size = metadata
            .get("size_bytes")
            .and_then(serde_json::Value::as_u64)
            .ok_or_else(|| SdkError::new(SdkErrorCode::Conflict, "会话附件缺少有效大小信息。"))?;
        let max_bytes = request
            .max_bytes
            .unwrap_or(MAX_SESSION_TARGET_FILE_BYTES)
            .clamp(1, MAX_SESSION_TARGET_FILE_BYTES);
        let artifact_root = PathBuf::from(&self.inner.config.background_task.artifact_dir);
        let delivery = match mode {
            FileDeliveryMode::Buffered => {
                if expected_size > max_bytes {
                    return Err(SdkError::new(
                        SdkErrorCode::ResourceExhausted,
                        "文件超过单次传输上限（32 MiB）。",
                    ));
                }
                let loaded = crate::model_input::read_stored_attachment_with_budget(
                    &artifact_root,
                    &metadata,
                    max_bytes as usize,
                )
                .await
                .map_err(|error| {
                    let msg = error.to_string();
                    if msg.contains("No such file") || msg.contains("not found") {
                        SdkError::new(SdkErrorCode::NotFound, "会话附件文件已不存在。")
                    } else {
                        SdkError::new(SdkErrorCode::Conflict, "会话附件校验失败，请重试。")
                    }
                })?;
                SessionTargetFileDelivery::Bytes(SessionTargetFileBytes {
                    name: loaded.name,
                    resolved_path: clean_uri.to_string(),
                    media_type: loaded.media_type,
                    sha256: expected_sha256,
                    size_bytes: loaded.data.len(),
                    target_id: "runtime-attachment".to_string(),
                    target_name: "会话附件".to_string(),
                    bytes: loaded.data,
                })
            }
            FileDeliveryMode::Stream => {
                if request.max_bytes.is_some_and(|max| expected_size > max) {
                    return Err(SdkError::new(
                        SdkErrorCode::ResourceExhausted,
                        "文件超过请求指定的字节预算。",
                    ));
                }
                let uri = clean_uri.to_string();
                let metadata_clone = metadata.clone();
                let sha256_copy = expected_sha256.clone();
                tokio::task::spawn_blocking(move || {
                    let (name, media_type, resolved_sha256, resolved_size, path) =
                        crate::model_input::resolve_stored_attachment_path(
                            &artifact_root,
                            &metadata_clone,
                        )
                        .map_err(|error| {
                            let msg = error.to_string();
                            if msg.contains("No such file") || msg.contains("not found") {
                                SdkError::new(SdkErrorCode::NotFound, "会话附件文件已不存在。")
                            } else {
                                SdkError::new(SdkErrorCode::Conflict, "会话附件校验失败，请重试。")
                            }
                        })?;
                    if resolved_sha256 != sha256_copy || resolved_size != expected_size {
                        return Err(SdkError::new(
                            SdkErrorCode::Conflict,
                            "会话附件元数据不一致，请重试。",
                        ));
                    }
                    let (file, meta) = open_regular_file(&path)?;
                    if meta.len() != expected_size {
                        return Err(SdkError::new(
                            SdkErrorCode::Conflict,
                            "会话附件长度不匹配，请重试。",
                        ));
                    }
                    let size_bytes = usize::try_from(expected_size).map_err(internal_error)?;
                    Ok(SessionTargetFileDelivery::Stream(SessionTargetFileBytes {
                        name,
                        resolved_path: uri,
                        media_type,
                        sha256: resolved_sha256,
                        size_bytes,
                        target_id: "runtime-attachment".to_string(),
                        target_name: "会话附件".to_string(),
                        bytes: file,
                    }))
                })
                .await
                .map_err(|error| internal_error(error.to_string()))??
            }
            FileDeliveryMode::LocationOnly => unreachable!(),
        };
        if !self
            .verify_session_principal(&session.id, principal_id)
            .await
            .map_err(internal_error)?
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "当前用户无权访问该会话附件。",
            ));
        }
        Ok(delivery)
    }

    pub(crate) async fn deliver_session_target_file(
        &self,
        principal_id: &str,
        session_id: &str,
        request: SessionTargetFileRead,
        local_open_target_id: Option<&str>,
        mode: FileDeliveryMode,
    ) -> Result<SessionTargetFileDelivery, SdkError> {
        let stream = mode == FileDeliveryMode::Stream;
        let budget = request.max_bytes;
        let local_open_target_id = file_scope_id(local_open_target_id)?;
        let trimmed_path = request.path.trim();
        if trimmed_path.starts_with(crate::model_input::ATTACHMENT_URI_PREFIX) {
            let session = self
                .get_session(session_id)
                .await
                .map_err(internal_error)?
                .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "对话不存在。"))?;
            if !self
                .verify_session_principal(session_id, principal_id)
                .await
                .map_err(internal_error)?
            {
                return Err(SdkError::new(
                    SdkErrorCode::Forbidden,
                    "当前用户无权访问该对话的文件。",
                ));
            }
            return self
                .deliver_session_attachment(principal_id, &session, trimmed_path, &request, mode)
                .await;
        }
        let clean_path =
            validate_requested_path_for_delivery(&request.path, local_open_target_id.is_some())?;
        let max_bytes = request
            .max_bytes
            .unwrap_or(MAX_SESSION_TARGET_FILE_BYTES)
            .clamp(1, MAX_SESSION_TARGET_FILE_BYTES);

        let session = self
            .get_session(session_id)
            .await
            .map_err(internal_error)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "对话不存在。"))?;
        if !self
            .verify_session_principal(session_id, principal_id)
            .await
            .map_err(internal_error)?
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "当前用户无权访问该对话的文件。",
            ));
        }

        let (target, scope_id) = self
            .resolve_session_file_target(principal_id, &session, &request)
            .await?;

        let location_unavailable = || {
            SdkError::new(
                SdkErrorCode::Conflict,
                "原文件在其他执行节点上，请先下载到本机。",
            )
        };
        if mode == FileDeliveryMode::LocationOnly
            && local_open_target_id != Some(target.id.as_str())
        {
            return Err(location_unavailable());
        }
        match target.kind {
            ExecutionTargetKind::InProcessLocal => {
                if target.status != ExecutionTargetStatus::Online {
                    return Err(SdkError::new(
                        SdkErrorCode::Unavailable,
                        "本机执行环境当前不可用。",
                    ));
                }
                let profile = self.inner.permissions.profile_for_session(&session.id);
                let native = local_open_target_id == Some(target.id.as_str());
                if !native && (clean_path.ends_with('/') || clean_path.ends_with('\\')) {
                    return Err(SdkError::new(
                        SdkErrorCode::InvalidArgument,
                        "暂不支持直接打开目录，请指定具体文件路径。",
                    ));
                }
                let local = target.clone();
                let delivery = tokio::task::spawn_blocking(move || {
                    let resolved = authorized_local_file_path(
                        &profile,
                        &clean_path,
                        local.workspace_root.as_deref(),
                    )?;
                    if native {
                        return local_file_location(&resolved, local.id, true)
                            .map(SessionTargetFileDelivery::Location);
                    }
                    let name = resolved
                        .file_name()
                        .and_then(|s| s.to_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| file_name_from_path(&clean_path, "file"));
                    if stream {
                        let (bytes, size_bytes, sha256) = open_stream(&resolved, budget, None)?;
                        return Ok(SessionTargetFileDelivery::Stream(SessionTargetFileBytes {
                            media_type: infer_media_type(&name).to_string(),
                            name,
                            resolved_path: resolved.to_string_lossy().into_owned(),
                            sha256,
                            size_bytes,
                            target_name: normalize_target_display_name(&local, None),
                            target_id: local.id,
                            bytes,
                        }));
                    }
                    let bytes = read_regular_file_bytes(&resolved, max_bytes)?;
                    Ok(SessionTargetFileDelivery::Bytes(SessionTargetFileBytes {
                        media_type: infer_media_type(&name).to_string(),
                        name,
                        resolved_path: resolved.to_string_lossy().into_owned(),
                        sha256: format!("{:x}", Sha256::digest(&bytes)),
                        size_bytes: bytes.len(),
                        target_name: normalize_target_display_name(&local, None),
                        target_id: local.id,
                        bytes,
                    }))
                })
                .await
                .map_err(|e| internal_error(e.to_string()))??;
                self.verify_session_file_receipt(principal_id, &session, &scope_id, &target)
                    .await?;
                Ok(delivery)
            }
            ExecutionTargetKind::EdgeNode => {
                let provider_node_id = target.provider_node_id.clone().ok_or_else(|| {
                    SdkError::new(SdkErrorCode::Unavailable, "远程执行节点缺少节点标识。")
                })?;
                let node = self
                    .inner
                    .store
                    .get_owned_execution_node(&provider_node_id, principal_id)
                    .await
                    .map_err(internal_error)?;
                let target_name =
                    normalize_target_display_name(&target, node.as_ref().map(|n| n.name.as_str()));
                if target.status != ExecutionTargetStatus::Online
                    || node
                        .as_ref()
                        .is_some_and(|n| n.status != ExecutionNodeStatus::Online)
                {
                    return Err(SdkError::new(
                        SdkErrorCode::Unavailable,
                        format!("执行节点（{target_name}）当前离线，无法打开文件。"),
                    ));
                }

                if local_open_target_id == Some(target.id.as_str()) && node.is_some() {
                    self.verify_session_file_receipt(principal_id, &session, &scope_id, &target)
                        .await?;
                    return Ok(SessionTargetFileDelivery::Location(
                        SessionTargetFileLocation::EdgePath {
                            target_id: target.id,
                            resolved_path: clean_path,
                        },
                    ));
                }

                if mode == FileDeliveryMode::LocationOnly {
                    return Err(location_unavailable());
                }
                if clean_path.ends_with('/') || clean_path.ends_with('\\') {
                    return Err(SdkError::new(
                        SdkErrorCode::InvalidArgument,
                        "暂不支持直接打开远端目录，请指定具体文件路径。",
                    ));
                }
                let destination_target = self
                    .inner
                    .store
                    .get_execution_target(DEFAULT_EXECUTION_TARGET_ID)
                    .await
                    .map_err(internal_error)?
                    .ok_or_else(|| {
                        SdkError::new(SdkErrorCode::Unavailable, "Runtime 缺少本地中转目标配置。")
                    })?;

                let transfer_id = new_file_proxy_transfer_id();
                let transfer_req = ArtifactTransferRequest {
                    transfer_id: transfer_id.clone(),
                    source: ArtifactLocation {
                        target_id: target.id.clone(),
                        workspace_identity: None,
                        path: clean_path.clone(),
                    },
                    destination: ArtifactLocation {
                        target_id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
                        workspace_identity: None,
                        path: "file-proxy-stage".to_string(),
                    },
                    overwrite: ArtifactOverwritePolicy::Replace,
                    expected_source_digest: None,
                    media_type: None,
                    origin: Some(ArtifactOrigin {
                        kind: ArtifactOriginKind::User,
                        principal_id: Some(principal_id.to_string()),
                        session_id: Some(session.id.clone()),
                        producer: Some("session_target_file_proxy".to_string()),
                    }),
                };
                transfer_req
                    .validate()
                    .map_err(|e: ArtifactTransferError| {
                        SdkError::new(SdkErrorCode::InvalidArgument, e.to_string())
                    })?;

                let identity = super::types::artifact_transfer_execution_identity(
                    principal_id,
                    &session.id,
                    &transfer_id,
                );
                let arguments = execution_arguments_from_transfer_request(&transfer_req)
                    .map_err(|e| internal_error(e.to_string()))?;
                let routes = ArtifactTransferRouteSnapshot {
                    source: ExecutionRouteSnapshot::freeze(&target),
                    destination: ExecutionRouteSnapshot::freeze(&destination_target),
                };
                let mut job_request: Value =
                    serde_json::from_str(&arguments).map_err(|e| internal_error(e.to_string()))?;
                job_request
                    .as_object_mut()
                    .ok_or_else(|| internal_error("invalid proxy request object"))?
                    .insert(
                        "request".to_string(),
                        serde_json::to_value(&transfer_req)
                            .map_err(|e| internal_error(e.to_string()))?,
                    );
                crate::execution_target::attach_artifact_transfer_routes(&mut job_request, &routes)
                    .map_err(|e| internal_error(e.to_string()))?;

                let request_event = Event::new(
                    identity.event_id.clone(),
                    "Runtime-ArtifactTransfer".to_string(),
                    "runtime_control".to_string(),
                    ARTIFACT_TRANSFER_REQUEST_TOPIC.to_string(),
                    serde_json::Map::from_iter([
                        ("context_id".to_string(), json!(session.context_id)),
                        ("session_id".to_string(), json!(session.id)),
                        ("principal_id".to_string(), json!(principal_id)),
                        ("thread_id".to_string(), json!(identity.thread_id)),
                        ("activation_id".to_string(), json!(identity.activation_id)),
                        ("job_id".to_string(), json!(identity.job_id)),
                        ("tool_call_id".to_string(), json!(identity.tool_call_id)),
                        ("tool_name".to_string(), json!(ARTIFACT_TRANSFER_TOOL_NAME)),
                        ("transfer_id".to_string(), json!(transfer_id)),
                        ("source".to_string(), json!(transfer_req.source)),
                        ("destination".to_string(), json!(transfer_req.destination)),
                        ("request".to_string(), json!(transfer_req)),
                        ("wake_policy".to_string(), json!("none")),
                    ]),
                );

                let job = ExecutionJobSpec {
                    activation_id: identity.activation_id.clone(),
                    thread_id: identity.thread_id.clone(),
                    agent_id: session.agent_id.clone(),
                    context_id: session.context_id.clone(),
                    session_id: session.id.clone(),
                    initiating_principal_id: Some(principal_id.to_string()),
                    target_id: target.id.clone(),
                    tool_call_id: identity.tool_call_id.clone(),
                    tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                    request: job_request,
                    retry_safety: crate::memory::ExecutionRetrySafety::ReconcileRequired,
                    requires_approval: true,
                }
                .into_new_job()
                .map_err(|e| internal_error(e.to_string()))?;

                let ensured = self
                    .inner
                    .store
                    .ensure_artifact_transfer_execution(NewArtifactTransferExecution {
                        request_event,
                        thread: NewThread {
                            response_annotations: crate::response_annotations::Protocol::Off,
                            model_alias: None,
                            reasoning_effort: None,
                            id: identity.thread_id.clone(),
                            agent_id: session.agent_id.clone(),
                            context_id: session.context_id.clone(),
                            session_id: session.id.clone(),
                            initiating_principal_id: Some(principal_id.to_string()),
                            root_turn_id: identity.event_id.clone(),
                            kind: ThreadKind::Execution,
                            executor_kind: ARTIFACT_TRANSFER_EXECUTOR_KIND.to_string(),
                            executor_id: Some(identity.job_id.clone()),
                            target_id: Some(target.id.clone()),
                            supervision: ThreadSupervision::runtime("session-file-proxy"),
                        },
                        activation: NewThreadActivation {
                            id: identity.activation_id,
                            agent_id: session.agent_id.clone(),
                            context_id: session.context_id.clone(),
                            session_id: session.id.clone(),
                            initiating_principal_id: Some(principal_id.to_string()),
                            trigger_event_id: identity.event_id.clone(),
                            trigger_sequence: 0,
                            trigger_kind: ARTIFACT_TRANSFER_REQUEST_TOPIC.to_string(),
                            parent_activation_id: None,
                            root_turn_id: identity.event_id,
                        },
                        job,
                    })
                    .await
                    .map_err(internal_error)?;

                let claim_token = format!("file-proxy-claim-{}", ensured.job.id);
                let claimed = match self
                    .inner
                    .store
                    .claim_execution_job(
                        &ensured.job.id,
                        ensured.job.revision,
                        "runtime-file-proxy",
                        &claim_token,
                        chrono::Utc::now()
                            + chrono::Duration::seconds(if stream {
                                STREAM_PROXY_TIMEOUT.as_secs() as i64 + 120
                            } else {
                                120
                            }),
                        Some("runtime-internal-file-proxy"),
                    )
                    .await
                    .map_err(internal_error)?
                {
                    crate::memory::ExecutionJobMutation::Updated(job)
                    | crate::memory::ExecutionJobMutation::Existing(job) => job,
                    other => {
                        return Err(internal_error(format!(
                            "unexpected claim outcome for file proxy job: {other:?}"
                        )));
                    }
                };

                let mut pending = PendingFileProxy {
                    runtime: self.clone(),
                    job_id: claimed.id.clone(),
                    claim: claim_token.clone(),
                    request: Some(transfer_req.clone()),
                };
                let mut cmd_route = edge_artifact_transfer_route_from_job(&claimed, &routes)
                    .map_err(|e| internal_error(e.to_string()))?;
                let channel = EdgeArtifactDataChannel {
                    direction: EdgeArtifactDataDirection::EdgeToRuntime,
                    payload_kind: EdgeArtifactPayloadKind::Detect,
                    expected_digest: None,
                    size_bytes: None,
                    max_size_bytes: if stream { budget } else { Some(max_bytes) },
                };
                if let Err(e) = attach_edge_artifact_data_channel(&mut cmd_route, &channel) {
                    pending.request = None;
                    self.finalize_file_proxy_job(
                        &claimed.id,
                        &claim_token,
                        &transfer_req,
                        Err((ExecutionJobStatus::Failed, e.to_string())),
                    )
                    .await;
                    return Err(internal_error(e.to_string()));
                }

                if let Err(e) = self
                    .inner
                    .store
                    .create_edge_command(NewEdgeCommand {
                        job_id: claimed.id.clone(),
                        target_id: target.id.clone(),
                        provider_node_id,
                        tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                        arguments,
                        route: cmd_route,
                    })
                    .await
                {
                    pending.request = None;
                    let msg = e.to_string();
                    self.finalize_file_proxy_job(
                        &claimed.id,
                        &claim_token,
                        &transfer_req,
                        Err((ExecutionJobStatus::Failed, msg.clone())),
                    )
                    .await;
                    return Err(internal_error(msg));
                }

                let deadline = tokio::time::Instant::now()
                    + if stream {
                        STREAM_PROXY_TIMEOUT
                    } else {
                        EDGE_FILE_PROXY_TIMEOUT
                    };
                let mut terminal_cmd = None;
                let mut wait_err: Option<SdkError> = None;
                let mut outcome_status = ExecutionJobStatus::Failed;

                loop {
                    let cmd = match self.inner.store.get_edge_command(&claimed.id).await {
                        Ok(Some(cmd)) => cmd,
                        Ok(None) => {
                            wait_err = Some(internal_error("file proxy EdgeCommand disappeared"));
                            break;
                        }
                        Err(e) => {
                            wait_err = Some(internal_error(e.to_string()));
                            break;
                        }
                    };
                    match cmd.status {
                        EdgeCommandStatus::Succeeded => {
                            terminal_cmd = Some(cmd);
                            break;
                        }
                        EdgeCommandStatus::Failed => {
                            let reason = cmd
                                .error
                                .unwrap_or_else(|| "远程节点读取文件失败".to_string());
                            wait_err = Some(map_edge_transfer_error(&reason));
                            break;
                        }
                        EdgeCommandStatus::Cancelled => {
                            outcome_status = ExecutionJobStatus::Cancelled;
                            wait_err = Some(SdkError::new(
                                SdkErrorCode::Conflict,
                                "远程文件读取已取消。",
                            ));
                            break;
                        }
                        EdgeCommandStatus::Lost => {
                            wait_err = Some(SdkError::new(
                                SdkErrorCode::Unavailable,
                                format!("执行节点（{target_name}）连接中断，未能完成文件读取。"),
                            ));
                            break;
                        }
                        EdgeCommandStatus::Claimed
                            if cmd.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                        {
                            outcome_status = ExecutionJobStatus::Cancelled;
                            let _ = self
                                .inner
                                .store
                                .request_edge_command_cancel(&claimed.id)
                                .await;
                            wait_err = Some(SdkError::new(
                                SdkErrorCode::Forbidden,
                                "该文件路径不在执行节点授权范围内，无法在未授权时直接打开。",
                            ));
                            break;
                        }
                        EdgeCommandStatus::Queued
                        | EdgeCommandStatus::Claimed
                        | EdgeCommandStatus::CancelRequested => {
                            let now = tokio::time::Instant::now();
                            if now >= deadline {
                                outcome_status = ExecutionJobStatus::Cancelled;
                                let _ = self
                                    .inner
                                    .store
                                    .request_edge_command_cancel(&claimed.id)
                                    .await;
                                wait_err = Some(SdkError::new(
                                    SdkErrorCode::Unavailable,
                                    format!(
                                        "从执行节点（{target_name}）读取文件超时，请确认节点在线后重试。"
                                    ),
                                ));
                                break;
                            }
                            let step = (deadline - now).min(EDGE_FILE_PROXY_POLL_STEP);
                            self.inner.store.wait_for_edge_command_change(step).await;
                        }
                    }
                }

                if let Some(err) = wait_err {
                    pending.request = None;
                    self.finalize_file_proxy_job(
                        &claimed.id,
                        &claim_token,
                        &transfer_req,
                        Err((outcome_status, err.message.clone())),
                    )
                    .await;
                    return Err(err);
                }

                let cmd = terminal_cmd.expect("terminal_cmd present");
                let receipt: ArtifactTransferReceipt = match cmd
                    .output
                    .as_deref()
                    .ok_or("Edge file proxy succeeded without receipt")
                    .and_then(|raw| serde_json::from_str(raw).map_err(|_| "invalid receipt JSON"))
                {
                    Ok(r) => r,
                    Err(msg) => {
                        pending.request = None;
                        self.finalize_file_proxy_job(
                            &claimed.id,
                            &claim_token,
                            &transfer_req,
                            Err((ExecutionJobStatus::Failed, msg.to_string())),
                        )
                        .await;
                        return Err(internal_error(msg));
                    }
                };

                if receipt.source.media_type.as_deref() == Some("application/vnd.morphz.directory")
                {
                    let err = SdkError::new(
                        SdkErrorCode::InvalidArgument,
                        "暂不支持直接打开远端目录，请指定具体文件路径。",
                    );
                    pending.request = None;
                    self.finalize_file_proxy_job(
                        &claimed.id,
                        &claim_token,
                        &transfer_req,
                        Err((ExecutionJobStatus::Failed, err.message.clone())),
                    )
                    .await;
                    return Err(err);
                }

                let stage_path = self
                    .inner
                    .artifact_transfer_stages
                    .stage_path(&claimed.id, ArtifactTransferStageKind::EdgeUpload);
                let resolved_path = if receipt.source.location.path.trim().is_empty() {
                    clean_path.clone()
                } else {
                    receipt.source.location.path.clone()
                };
                let name =
                    file_name_from_path(&resolved_path, &file_name_from_path(&clean_path, "file"));
                let media_type = receipt
                    .source
                    .media_type
                    .as_deref()
                    .filter(|m| !m.trim().is_empty() && *m != "application/octet-stream")
                    .map(str::to_string)
                    .unwrap_or_else(|| infer_media_type(&name).to_string());

                let target_id = target.id.clone();
                let delivery = tokio::task::spawn_blocking(move || {
                    let (parent, name_on_disk) = stage_path
                        .parent()
                        .zip(stage_path.file_name())
                        .ok_or_else(|| internal_error("file proxy stage path is invalid"))?;
                    let path = std::fs::canonicalize(parent)
                        .map_err(map_io_error)?
                        .join(name_on_disk);
                    if stream {
                        let (bytes, size_bytes, sha256) =
                            open_stream(&path, budget, Some(&receipt))?;
                        return Ok(SessionTargetFileDelivery::Stream(SessionTargetFileBytes {
                            name,
                            resolved_path,
                            media_type,
                            sha256,
                            size_bytes,
                            target_id,
                            target_name,
                            bytes,
                        }));
                    }
                    let bytes = read_regular_file_bytes(&path, max_bytes)?;
                    let sha256 = format!("{:x}", Sha256::digest(&bytes));
                    let prefixed_sha256 = format!("sha256:{sha256}");
                    if receipt.source.content_digest.as_deref() != Some(prefixed_sha256.as_str())
                        || receipt.source.size_bytes != Some(bytes.len() as u64)
                        || receipt.bytes_transferred != bytes.len() as u64
                    {
                        return Err(SdkError::new(
                            SdkErrorCode::Conflict,
                            "远程文件校验摘要不匹配，文件未打开。",
                        ));
                    }
                    Ok(SessionTargetFileDelivery::Bytes(SessionTargetFileBytes {
                        name,
                        resolved_path,
                        media_type,
                        sha256,
                        size_bytes: bytes.len(),
                        target_id,
                        target_name,
                        bytes,
                    }))
                })
                .await
                .map_err(internal_error)
                .and_then(|d| d);
                pending.request = None;
                // The open stream owns the file handle after stage cleanup.
                self.finalize_file_proxy_job(
                    &claimed.id,
                    &claim_token,
                    &transfer_req,
                    delivery
                        .as_ref()
                        .map(|_| "session target file proxy read completed")
                        .map_err(|e| (ExecutionJobStatus::Failed, e.message.clone())),
                )
                .await;
                let delivery = delivery?;
                self.verify_session_file_receipt(principal_id, &session, &scope_id, &target)
                    .await?;
                Ok(delivery)
            }
            ExecutionTargetKind::ManagedSsh | ExecutionTargetKind::ManagedCloudWorker => {
                Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "暂不支持直接打开当前类型节点上的文件。",
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifact::{
        ArtifactDescriptor, ArtifactOrigin, ArtifactOriginKind, ARTIFACT_TRANSFER_TOOL_NAME,
    };
    use crate::config::AppConfig;
    use crate::llm::{Client, Message, Response, ToolDefinition};
    use crate::memory::{
        ExecutionTargetRegistration, NewNodePairingCode, NewSession, PairExecutionNode,
        SessionMountKind, SessionUpdate,
    };
    use crate::permission::PermissionMode;
    use crate::test_sqlite::TempSqliteDb;

    struct DummyClient;

    #[async_trait::async_trait]
    impl Client for DummyClient {
        async fn create_completion(
            &self,
            _messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
        ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
            Ok(Response {
                content: "ok".to_string(),
                tool_calls: Vec::new(),
            })
        }
    }

    async fn build_test_runtime(ws: &Path, db_path: &Path, local_enabled: bool) -> MorphzRuntime {
        let mut config = AppConfig::default();
        config.permissions.mode = PermissionMode::FullAccess;
        config.permissions.workspace_root = ws.to_string_lossy().into_owned();
        config.execution_targets.local_enabled = local_enabled;
        config.execution_targets.local_artifact_transfer_enabled = true;
        config.background_task.artifact_dir = ws.join("stages").to_string_lossy().into_owned();
        let runtime = MorphzRuntime::builder(config, Arc::new(DummyClient))
            .database_path(db_path.to_string_lossy())
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        runtime
    }

    async fn create_test_session(
        runtime: &MorphzRuntime,
        id: &str,
    ) -> crate::memory::SessionRecord {
        runtime
            .create_session(NewSession {
                id: id.to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "test".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap()
    }

    async fn pair_online_edge_target(
        runtime: &MorphzRuntime,
        node_id: &str,
        target_id: &str,
        node_name: &str,
        status: ExecutionNodeStatus,
    ) {
        runtime
            .inner
            .store
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: format!("hash-{node_id}"),
                owner_principal_id: runtime.identity().principal_id.clone(),
                expires_at: chrono::Utc::now() + chrono::Duration::minutes(5),
            })
            .await
            .unwrap();
        let mut node = runtime
            .inner
            .store
            .pair_execution_node(PairExecutionNode {
                node_id: node_id.to_string(),
                code_hash: format!("hash-{node_id}"),
                name: node_name.to_string(),
                device_key_fingerprint: format!("fp-{node_id}"),
                device_public_key: "ed25519:dummy".to_string(),
                protocol_version: 1,
                platform: Some("darwin-arm64".to_string()),
                capabilities: vec![
                    "exec".to_string(),
                    "read".to_string(),
                    ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                ],
                metadata: json!({}),
            })
            .await
            .unwrap();
        if status == ExecutionNodeStatus::Online {
            node = runtime
                .inner
                .store
                .heartbeat_execution_node(
                    &node.id,
                    Some("darwin-arm64".to_string()),
                    vec!["read".to_string(), ARTIFACT_TRANSFER_TOOL_NAME.to_string()],
                    json!({}),
                )
                .await
                .unwrap()
                .unwrap();
        }
        assert_eq!(node.id, node_id);
        runtime
            .inner
            .store
            .register_execution_target(ExecutionTargetRegistration {
                id: target_id.to_string(),
                kind: ExecutionTargetKind::EdgeNode,
                name: node_name.to_string(),
                owner_principal_id: Some(runtime.identity().principal_id.clone()),
                provider_node_id: Some(node_id.to_string()),
                status: if status == ExecutionNodeStatus::Online {
                    ExecutionTargetStatus::Online
                } else {
                    ExecutionTargetStatus::Offline
                },
                platform: Some("darwin-arm64".to_string()),
                workspace_root: Some("/remote/ws".to_string()),
                capabilities: vec![
                    "exec".to_string(),
                    "read".to_string(),
                    ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                ],
                metadata: json!({}),
                policy_digest: "edge-policy".to_string(),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();
    }

    #[test]
    fn path_validation_rejects_escape_and_directories() {
        assert!(validate_requested_path("").is_err());
        assert!(validate_requested_path("   ").is_err());
        assert!(validate_requested_path("/tmp/dir/").is_err());
        assert!(validate_requested_path("sub/").is_err());
        assert!(validate_requested_path("../secret.txt").is_err());
        assert!(validate_requested_path("a/../secret.txt").is_err());
        assert!(validate_requested_path("a\\b.txt").is_err());
        assert!(validate_requested_path("a\0b.txt").is_err());
        assert_eq!(
            validate_requested_path("docs/readme.md").unwrap(),
            "docs/readme.md"
        );
        assert_eq!(
            validate_requested_path("/tmp/out.pdf").unwrap(),
            "/tmp/out.pdf"
        );
    }

    #[test]
    fn path_validation_for_native_delivery_allows_home_and_directories_safely() {
        assert_eq!(
            validate_requested_path_for_delivery(
                "~/Codes/morphz-ai-biz/docs/whitepaper/edition-2026-12/",
                true
            )
            .unwrap(),
            "~/Codes/morphz-ai-biz/docs/whitepaper/edition-2026-12/"
        );
        assert_eq!(
            validate_requested_path_for_delivery("~/Codes/doc.md", false).unwrap(),
            "~/Codes/doc.md"
        );
        assert!(validate_requested_path_for_delivery("~/Codes/dir/", false).is_err());
        assert_eq!(
            validate_requested_path_for_delivery("/tmp/docs/", true).unwrap(),
            "/tmp/docs/"
        );
        for invalid in [
            "~/",
            "~//etc",
            "~/../secret",
            "~/a/../b/",
            "~/./file.md",
            "~/a//",
            "~/a\\b",
            "/",
            "C:\\",
            "C:/",
            "//server/share",
        ] {
            assert!(
                validate_requested_path_for_delivery(invalid, true).is_err(),
                "expected error for {invalid}"
            );
        }
    }

    #[tokio::test]
    async fn native_local_directory_location_enforces_mode_home_and_protected_paths() {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let db = TempSqliteDb::new().unwrap();
        let folder = dir.path().join("edition-2026-12");
        let home_folder = home.path().join("Codes/whitepaper/edition-2026-12");
        let env_file = home.path().join(".env");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(&home_folder).unwrap();
        std::fs::write(&env_file, b"SECRET=1").unwrap();

        let runtime = build_test_runtime(dir.path(), db.path(), true).await;
        let principal = runtime.identity().principal_id.clone();
        let session = create_test_session(&runtime, "s-dir").await;

        // Native location succeeds for directory with and without trailing slash.
        for req_path in [
            format!("{}/", folder.display()),
            folder.display().to_string(),
        ] {
            let loc = runtime
                .prepare_session_target_file(
                    &principal,
                    &session.id,
                    SessionTargetFileRead {
                        path: req_path,
                        target_id: None,
                        thread_id: None,
                        root_turn_id: None,
                        max_bytes: None,
                    },
                    Some(DEFAULT_EXECUTION_TARGET_ID),
                )
                .await
                .unwrap();
            let SessionTargetFileDelivery::Location(SessionTargetFileLocation::LocalPath {
                resolved_path,
                entry_kind,
                ..
            }) = loc
            else {
                panic!("expected local directory location receipt");
            };
            assert_eq!(Path::new(&resolved_path), folder.canonicalize().unwrap());
            assert_eq!(entry_kind, Some(SessionTargetEntryKind::Directory));
        }

        // Non-native delivery (web preview / download) must reject directories.
        let err = runtime
            .prepare_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: format!("{}/", folder.display()),
                    target_id: None,
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, SdkErrorCode::InvalidArgument);

        // Home-relative resolution expands against injected home_dir without mutating process env.
        let profile = runtime.inner.permissions.profile_for_session(&session.id);
        let resolved_home = authorized_local_file_path_with_home(
            &profile,
            "~/Codes/whitepaper/edition-2026-12/",
            None,
            Some(home.path()),
        )
        .unwrap();
        assert_eq!(resolved_home, home_folder.canonicalize().unwrap());
        let protected_home = authorized_local_file_path_with_home(
            &profile,
            "~/.env",
            None,
            Some(home.path()),
        )
        .unwrap_err();
        assert_eq!(protected_home.code, SdkErrorCode::Forbidden);

        // Remote EdgeNode must reject directories immediately without starting a transfer.
        let edge_target_id = "edge-remote-dir-test";
        pair_online_edge_target(
            &runtime,
            "node-remote-dir-test",
            edge_target_id,
            "Remote Mac",
            ExecutionNodeStatus::Online,
        )
        .await;
        let edge_err = runtime
            .prepare_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: "~/Codes/whitepaper/".to_string(),
                    target_id: Some(edge_target_id.to_string()),
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
                Some(DEFAULT_EXECUTION_TARGET_ID),
            )
            .await
            .unwrap_err();
        assert_eq!(edge_err.code, SdkErrorCode::InvalidArgument);
    }

    #[tokio::test]
    async fn local_session_target_file_enforces_protected_paths_size_and_hosted_restriction() {
        let dir = tempfile::tempdir().unwrap();
        let db = TempSqliteDb::new().unwrap();
        tokio::fs::write(dir.path().join("report.md"), b"# Report\nhello")
            .await
            .unwrap();
        tokio::fs::write(dir.path().join(".env"), b"SECRET=1")
            .await
            .unwrap();

        let runtime = build_test_runtime(dir.path(), db.path(), true).await;
        let principal = runtime.identity().principal_id.clone();
        let session = create_test_session(&runtime, "s-local").await;

        let ok = runtime
            .read_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: "report.md".to_string(),
                    target_id: None,
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(ok.name, "report.md");
        assert_eq!(ok.bytes, b"# Report\nhello");
        assert!(ok.media_type.starts_with("text/markdown"));

        let protected = runtime
            .read_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: ".env".to_string(),
                    target_id: None,
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(protected.code, SdkErrorCode::Forbidden);

        let too_big = runtime
            .read_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: "report.md".to_string(),
                    target_id: None,
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: Some(4),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(too_big.code, SdkErrorCode::ResourceExhausted);

        let missing = runtime
            .read_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: "missing.txt".to_string(),
                    target_id: None,
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(missing.code, SdkErrorCode::NotFound);

        let hosted_dir = tempfile::tempdir().unwrap();
        let hosted_db = TempSqliteDb::new().unwrap();
        tokio::fs::write(hosted_dir.path().join("secret.txt"), b"container-secret")
            .await
            .unwrap();
        let hosted = build_test_runtime(hosted_dir.path(), hosted_db.path(), false).await;
        let hosted_principal = hosted.identity().principal_id.clone();
        let hosted_session = create_test_session(&hosted, "s-hosted").await;
        let blocked = hosted
            .read_session_target_file(
                &hosted_principal,
                &hosted_session.id,
                SessionTargetFileRead {
                    path: "secret.txt".to_string(),
                    target_id: Some(DEFAULT_EXECUTION_TARGET_ID.to_string()),
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(blocked.code, SdkErrorCode::Forbidden);
    }

    #[tokio::test]
    async fn historical_file_uses_only_the_authorized_pinned_thread() {
        let dir = tempfile::tempdir().unwrap();
        let db = TempSqliteDb::new().unwrap();
        let runtime = build_test_runtime(dir.path(), db.path(), true).await;
        let principal = &runtime.identity().principal_id;
        let session = create_test_session(&runtime, "file-origin").await;
        let other = create_test_session(&runtime, "other-dialogue").await;
        tokio::fs::write(dir.path().join("report.md"), b"local original")
            .await
            .unwrap();
        pair_online_edge_target(
            &runtime,
            "fixture-edge",
            "fixture-target",
            "fixture node",
            ExecutionNodeStatus::Offline,
        )
        .await;
        runtime
            .update_session(
                &session.id,
                SessionUpdate {
                    default_target_id: Some(Some("fixture-target".into())),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        for (id, owner, target) in [
            (
                "original",
                principal.as_str(),
                Some(DEFAULT_EXECUTION_TARGET_ID),
            ),
            ("remote", principal.as_str(), Some("fixture-target")),
            ("unbound", principal.as_str(), None),
            (
                "other-reader",
                "fixture-other-reader",
                Some(DEFAULT_EXECUTION_TARGET_ID),
            ),
        ] {
            runtime
                .inner
                .store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: format!("thread-{id}"),
                    agent_id: session.agent_id.clone(),
                    context_id: session.context_id.clone(),
                    session_id: session.id.clone(),
                    initiating_principal_id: Some(owner.into()),
                    root_turn_id: format!("root-{id}"),
                    kind: ThreadKind::DialogueTurn,
                    executor_kind: "self".into(),
                    executor_id: None,
                    target_id: target.map(str::to_owned),
                    supervision: ThreadSupervision::runtime("file-test"),
                })
                .await
                .unwrap();
        }
        let request = |thread: Option<&str>, root: Option<&str>, target: Option<&str>| {
            SessionTargetFileRead {
                path: "report.md".into(),
                target_id: target.map(str::to_owned),
                thread_id: thread.map(str::to_owned),
                root_turn_id: root.map(str::to_owned),
                max_bytes: None,
            }
        };
        let movie = dir.path().join("movie.mp4");
        let large = 110_358_389;
        std::fs::File::create(&movie)
            .unwrap()
            .set_len(large)
            .unwrap();
        let mut native = request(Some("thread-original"), Some("root-original"), None);
        native.path = "movie.mp4".into();
        let location = runtime
            .prepare_session_target_file(
                principal,
                &session.id,
                native.clone(),
                Some(DEFAULT_EXECUTION_TARGET_ID),
            )
            .await
            .unwrap();
        let SessionTargetFileDelivery::Location(SessionTargetFileLocation::LocalPath {
            target_id,
            resolved_path,
            size_bytes,
            ..
        }) = location
        else {
            panic!("native open must not read file bytes");
        };
        assert_eq!(target_id, DEFAULT_EXECUTION_TARGET_ID);
        assert_eq!(Path::new(&resolved_path), movie.canonicalize().unwrap());
        assert_eq!(size_bytes, large.to_string());
        for preference in [None, Some("fixture-target")] {
            let failure = runtime
                .prepare_session_target_file(principal, &session.id, native.clone(), preference)
                .await
                .unwrap_err();
            assert_eq!(failure.code, SdkErrorCode::ResourceExhausted);
        }
        native.path = ".env".into();
        std::fs::write(dir.path().join(".env"), b"private").unwrap();
        assert_eq!(
            runtime
                .prepare_session_target_file(
                    principal,
                    &session.id,
                    native,
                    Some(DEFAULT_EXECUTION_TARGET_ID)
                )
                .await
                .unwrap_err()
                .code,
            SdkErrorCode::Forbidden
        );
        for read in [
            request(None, Some("root-original"), None),
            request(Some("thread-original"), Some("root-original"), None),
        ] {
            let file = runtime
                .read_session_target_file(principal, &session.id, read)
                .await
                .unwrap();
            assert_eq!(file.target_id, DEFAULT_EXECUTION_TARGET_ID);
            assert_eq!(file.bytes, b"local original");
        }
        for (session_id, read, code) in [
            (
                &other.id,
                request(Some("thread-original"), None, None),
                SdkErrorCode::NotFound,
            ),
            (
                &session.id,
                request(Some("thread-original"), Some("root-remote"), None),
                SdkErrorCode::NotFound,
            ),
            (
                &session.id,
                request(None, Some("root-other-reader"), None),
                SdkErrorCode::NotFound,
            ),
            (
                &session.id,
                request(None, Some("root-missing"), None),
                SdkErrorCode::NotFound,
            ),
            (
                &session.id,
                request(None, Some("root-unbound"), None),
                SdkErrorCode::Unavailable,
            ),
            (
                &session.id,
                request(None, Some("root-remote"), None),
                SdkErrorCode::Unavailable,
            ),
            (
                &session.id,
                request(None, Some("root-original"), Some("fixture-target")),
                SdkErrorCode::Conflict,
            ),
        ] {
            let native_denied = runtime
                .prepare_session_target_file(
                    principal,
                    session_id,
                    read.clone(),
                    Some(DEFAULT_EXECUTION_TARGET_ID),
                )
                .await
                .unwrap_err();
            assert_eq!(native_denied.code, code, "{}", native_denied.message);
            let denied = runtime
                .read_session_target_file(principal, session_id, read)
                .await
                .unwrap_err();
            assert_eq!(denied.code, code, "{}", denied.message);
        }
    }

    #[tokio::test]
    async fn edge_session_target_file_proxies_bytes_cleans_stage_and_closes_projections() {
        let dir = tempfile::tempdir().unwrap();
        let db = TempSqliteDb::new().unwrap();
        let runtime = build_test_runtime(dir.path(), db.path(), false).await;
        let principal = runtime.identity().principal_id.clone();
        let session = create_test_session(&runtime, "s-edge").await;

        pair_online_edge_target(
            &runtime,
            "node-mini-m4",
            "target-mini-m4",
            "mini-m4",
            ExecutionNodeStatus::Online,
        )
        .await;
        runtime
            .update_session(
                &session.id,
                SessionUpdate {
                    default_target_id: Some(Some("target-mini-m4".to_string())),
                    ..SessionUpdate::default()
                },
            )
            .await
            .unwrap();

        let edge = runtime
            .prepare_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: "movie.mp4".into(),
                    target_id: None,
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
                Some("target-mini-m4"),
            )
            .await
            .unwrap();
        assert!(
            matches!(edge, SessionTargetFileDelivery::Location(SessionTargetFileLocation::EdgePath { target_id, resolved_path }) if target_id == "target-mini-m4" && resolved_path == "movie.mp4")
        );

        let mismatch = runtime
            .deliver_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: "movie.mp4".into(),
                    target_id: None,
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
                Some("target-default"),
                FileDeliveryMode::LocationOnly,
            )
            .await
            .unwrap_err();
        assert!(mismatch.message.contains("其他执行节点"));

        for stream in [false, true] {
            let payload_bytes = b"# Remote Summary\nGenerated on mini-m4!\n".to_vec();
            let size = if stream {
                320 * 1024 * 1024 + 17
            } else {
                payload_bytes.len() as u64
            };
            let expected_sha = if stream {
                let mut hash = Sha256::new();
                std::io::copy(&mut std::io::repeat(0).take(size), &mut hash).unwrap();
                format!("sha256:{:x}", hash.finalize())
            } else {
                format!("sha256:{:x}", Sha256::digest(&payload_bytes))
            };
            let worker_runtime = runtime.clone();
            let worker_bytes = payload_bytes.clone();
            let worker_sha = expected_sha.clone();
            let worker = tokio::spawn(async move {
                let cmd = loop {
                    match worker_runtime
                        .claim_edge_command(
                            "node-mini-m4",
                            "edge-worker",
                            "claim-tok-1",
                            chrono::Utc::now() + chrono::Duration::minutes(1),
                            1,
                        )
                        .await
                        .unwrap()
                    {
                        Some(cmd) => break cmd,
                        None => tokio::time::sleep(std::time::Duration::from_millis(20)).await,
                    }
                };
                let stage = worker_runtime
                    .artifact_transfer_stages()
                    .prepare_stage_path(&cmd.job_id, ArtifactTransferStageKind::EdgeUpload)
                    .await
                    .unwrap();
                let channel =
                    crate::execution_target::edge_artifact_data_channel_from_route(&cmd.route)
                        .unwrap()
                        .unwrap();
                assert_eq!(
                    channel.max_size_bytes,
                    if stream {
                        None
                    } else {
                        Some(MAX_SESSION_TARGET_FILE_BYTES)
                    }
                );
                if stream {
                    std::fs::File::create(&stage)
                        .unwrap()
                        .set_len(size)
                        .unwrap();
                } else {
                    tokio::fs::write(&stage, &worker_bytes).await.unwrap();
                }
                let receipt = ArtifactTransferReceipt {
                    transfer_id: format!("transfer:{}", cmd.job_id),
                    source: ArtifactDescriptor {
                        artifact_id: format!("artifact:{worker_sha}"),
                        location: ArtifactLocation {
                            target_id: "target-mini-m4".to_string(),
                            workspace_identity: None,
                            path: "/remote/ws/中文报告.md".to_string(),
                        },
                        content_digest: Some(worker_sha),
                        size_bytes: Some(size),
                        media_type: Some("text/markdown".to_string()),
                        origin: Some(ArtifactOrigin {
                            kind: ArtifactOriginKind::User,
                            principal_id: None,
                            session_id: None,
                            producer: None,
                        }),
                    },
                    destination: ArtifactDescriptor {
                        artifact_id: "artifact:dest".to_string(),
                        location: ArtifactLocation {
                            target_id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
                            workspace_identity: None,
                            path: "file-proxy-stage".to_string(),
                        },
                        content_digest: None,
                        size_bytes: Some(size),
                        media_type: Some("text/markdown".to_string()),
                        origin: None,
                    },
                    transport: "runtime_edge_channel".to_string(),
                    bytes_transferred: size,
                };
                worker_runtime
                    .finish_edge_command(
                        &cmd.job_id,
                        cmd.revision,
                        "claim-tok-1",
                        EdgeCommandStatus::Succeeded,
                        Some(serde_json::to_string(&receipt).unwrap()),
                        None,
                    )
                    .await
                    .unwrap();
                cmd.job_id
            });

            let result = runtime
                .deliver_session_target_file(
                    &principal,
                    &session.id,
                    SessionTargetFileRead {
                        path: "/remote/ws/中文报告.md".to_string(),
                        target_id: None,
                        thread_id: None,
                        root_turn_id: None,
                        max_bytes: None,
                    },
                    None,
                    if stream {
                        FileDeliveryMode::Stream
                    } else {
                        FileDeliveryMode::Buffered
                    },
                )
                .await
                .unwrap();

            let job_id = worker.await.unwrap();
            if stream {
                use futures_util::StreamExt;
                let SessionTargetFileDelivery::Stream(file) = result else {
                    panic!("expected a stream")
                };
                assert_eq!(format!("sha256:{}", file.sha256), expected_sha);
                let mut chunks = Box::pin(file.into_chunks().bytes);
                let mut count = 0;
                while let Some(chunk) = chunks.next().await {
                    let chunk = chunk.unwrap();
                    assert!(chunk.len() <= 128 * 1024);
                    count += chunk.len() as u64;
                }
                assert_eq!(count, size);
            } else {
                let SessionTargetFileDelivery::Bytes(result) = result else {
                    panic!("expected buffered bytes")
                };
                assert_eq!(result.name, "中文报告.md");
                assert_eq!(result.resolved_path, "/remote/ws/中文报告.md");
                assert_eq!(result.target_id, "target-mini-m4");
                assert_eq!(result.target_name, "mini-m4");
                assert_eq!(result.bytes, payload_bytes);
                assert_eq!(format!("sha256:{}", result.sha256), expected_sha);
            }
            let stage = runtime
                .artifact_transfer_stages()
                .stage_path(&job_id, ArtifactTransferStageKind::EdgeUpload);
            assert!(!tokio::fs::try_exists(&stage).await.unwrap());

            let repaired = runtime
                .reconcile_artifact_transfer_scheduler_projections()
                .await
                .unwrap();
            assert_eq!(repaired, 0);
        }
    }

    #[tokio::test]
    async fn session_target_file_stream_withholds_corrupt_last_chunk() {
        use futures_util::StreamExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("movie.mp4");
        std::fs::write(&path, vec![0; 128 * 1024 + 1]).unwrap();
        let (bytes, size_bytes, sha256) = open_stream(&path, None, None).unwrap();
        let file = SessionTargetFileBytes {
            name: "movie.mp4".into(),
            target_name: String::new(),
            target_id: String::new(),
            resolved_path: String::new(),
            media_type: String::new(),
            size_bytes,
            sha256,
            bytes,
        };
        let mut chunks = Box::pin(file.into_chunks().bytes);
        assert_eq!(chunks.next().await.unwrap().unwrap().len(), 128 * 1024);
        std::fs::write(&path, vec![1; size_bytes]).unwrap();
        assert!(chunks.next().await.unwrap().is_err());
    }

    #[tokio::test]
    async fn edge_session_target_file_rejects_offline_node() {
        let dir = tempfile::tempdir().unwrap();
        let db = TempSqliteDb::new().unwrap();
        let runtime = build_test_runtime(dir.path(), db.path(), false).await;
        let principal = runtime.identity().principal_id.clone();
        let session = create_test_session(&runtime, "s-offline").await;
        pair_online_edge_target(
            &runtime,
            "node-offline",
            "target-offline",
            "mini-m2",
            ExecutionNodeStatus::Offline,
        )
        .await;

        let err = runtime
            .read_session_target_file(
                &principal,
                &session.id,
                SessionTargetFileRead {
                    path: "out.txt".to_string(),
                    target_id: Some("target-offline".to_string()),
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, SdkErrorCode::Unavailable);
        assert!(err.message.contains("mini-m2"));
    }

    #[tokio::test]
    async fn historical_file_uses_exact_origin_even_when_the_session_default_changed() {
        let dir = tempfile::tempdir().unwrap();
        let db = TempSqliteDb::new().unwrap();
        let runtime = build_test_runtime(dir.path(), db.path(), false).await;
        let principal = runtime.identity().principal_id.clone();
        let session = create_test_session(&runtime, "s-multi").await;

        pair_online_edge_target(
            &runtime,
            "node-sandbox",
            "target-sandbox",
            "Cloud Sandbox",
            ExecutionNodeStatus::Online,
        )
        .await;
        pair_online_edge_target(
            &runtime,
            "node-m4",
            "target-m4",
            "mini-m4",
            ExecutionNodeStatus::Online,
        )
        .await;

        // Two nodes share a workspace path; neither that path nor current
        // availability determines which execution produced the file.
        pair_online_edge_target(
            &runtime,
            "node-sandbox-old",
            "target-sandbox-old",
            "Legacy Sandbox",
            ExecutionNodeStatus::Offline,
        )
        .await;
        runtime
            .inner
            .store
            .register_execution_target(ExecutionTargetRegistration {
                id: "target-sandbox-old".to_string(),
                kind: ExecutionTargetKind::EdgeNode,
                name: "Legacy Sandbox".to_string(),
                owner_principal_id: Some(principal.clone()),
                provider_node_id: Some("node-sandbox-old".to_string()),
                status: ExecutionTargetStatus::Offline,
                platform: Some("linux".to_string()),
                workspace_root: Some("/workspace".to_string()),
                capabilities: vec!["read".to_string(), "write".to_string(), "exec".to_string()],
                metadata: json!({}),
                policy_digest: "old-sandbox-policy".to_string(),
                last_seen_at: None,
            })
            .await
            .unwrap();

        // Distinct workspace roots for Cloud Sandbox vs mini-m4
        runtime
            .inner
            .store
            .register_execution_target(ExecutionTargetRegistration {
                id: "target-sandbox".to_string(),
                kind: ExecutionTargetKind::EdgeNode,
                name: "Cloud Sandbox".to_string(),
                owner_principal_id: Some(principal.clone()),
                provider_node_id: Some("node-sandbox".to_string()),
                status: ExecutionTargetStatus::Online,
                platform: Some("linux".to_string()),
                workspace_root: Some("/workspace".to_string()),
                capabilities: vec!["read".to_string(), "write".to_string(), "exec".to_string()],
                metadata: json!({}),
                policy_digest: "sandbox-policy".to_string(),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .register_execution_target(ExecutionTargetRegistration {
                id: "target-m4".to_string(),
                kind: ExecutionTargetKind::EdgeNode,
                name: "mini-m4".to_string(),
                owner_principal_id: Some(principal.clone()),
                provider_node_id: Some("node-m4".to_string()),
                status: ExecutionTargetStatus::Online,
                platform: Some("darwin-arm64".to_string()),
                workspace_root: Some("/Users/shafreeck".to_string()),
                capabilities: vec!["read".to_string(), "write".to_string(), "exec".to_string()],
                metadata: json!({}),
                policy_digest: "m4-policy".to_string(),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();

        let session = runtime
            .update_session(
                &session.id,
                SessionUpdate {
                    default_target_id: Some(Some("target-m4".to_string())),
                    ..SessionUpdate::default()
                },
            )
            .await
            .unwrap()
            .unwrap();

        // Main thread has a recent mini-m4 job, and spawned turn-sb wrote /tmp/turn-sb.txt on sandbox.
        runtime
            .inner
            .store
            .ensure_thread(NewThread {
                id: "thread-main".to_string(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(principal.clone()),
                root_turn_id: "turn-m4".to_string(),
                kind: ThreadKind::DialogueTurn,
                executor_kind: "chat".to_string(),
                executor_id: None,
                target_id: Some("target-m4".to_string()),
                model_alias: None,
                reasoning_effort: None,
                response_annotations: crate::response_annotations::Protocol::Off,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .ensure_thread_activation(NewThreadActivation {
                id: "act-main".to_string(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(principal.clone()),
                trigger_event_id: "turn-m4".to_string(),
                trigger_sequence: 1,
                trigger_kind: "chat/user".to_string(),
                parent_activation_id: None,
                root_turn_id: "turn-m4".to_string(),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .create_execution_job(
                ExecutionJobSpec {
                    activation_id: "act-main".to_string(),
                    thread_id: "thread-main".to_string(),
                    agent_id: session.agent_id.clone(),
                    context_id: session.context_id.clone(),
                    session_id: session.id.clone(),
                    initiating_principal_id: Some(principal.clone()),
                    target_id: "target-m4".to_string(),
                    tool_call_id: "call-m4".to_string(),
                    tool_name: "write".to_string(),
                    request: json!({ "path": "/Users/shafreeck/note-m4.txt" }),
                    retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
                    requires_approval: false,
                }
                .into_new_job()
                .unwrap(),
            )
            .await
            .unwrap();

        runtime
            .inner
            .store
            .ensure_thread(NewThread {
                id: "thread-sb".to_string(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(principal.clone()),
                root_turn_id: "turn-sb".to_string(),
                kind: ThreadKind::Execution,
                executor_kind: "plan".to_string(),
                executor_id: None,
                target_id: Some("target-sandbox".to_string()),
                model_alias: None,
                reasoning_effort: None,
                response_annotations: crate::response_annotations::Protocol::Off,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .ensure_thread_activation(NewThreadActivation {
                id: "act-sb".to_string(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(principal.clone()),
                trigger_event_id: "turn-sb".to_string(),
                trigger_sequence: 2,
                trigger_kind: "chat/user".to_string(),
                parent_activation_id: None,
                root_turn_id: "turn-sb".to_string(),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .create_execution_job(
                ExecutionJobSpec {
                    activation_id: "act-sb".to_string(),
                    thread_id: "thread-sb".to_string(),
                    agent_id: session.agent_id.clone(),
                    context_id: session.context_id.clone(),
                    session_id: session.id.clone(),
                    initiating_principal_id: Some(principal.clone()),
                    target_id: "target-sandbox".to_string(),
                    tool_call_id: "call-sb".to_string(),
                    tool_name: "write".to_string(),
                    request: json!({ "path": "/tmp/turn-sb.txt" }),
                    retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
                    requires_approval: false,
                }
                .into_new_job()
                .unwrap(),
            )
            .await
            .unwrap();

        // A root without a matching source must never fall back to a node
        // whose workspace happened to contain the displayed path.
        let unknown_source = runtime
            .resolve_session_file_target(
                &principal,
                &session,
                &SessionTargetFileRead {
                    path: "/workspace/小雨的便签-20261210.txt".to_string(),
                    target_id: None,
                    thread_id: Some("thread-main".to_string()),
                    root_turn_id: Some("turn-historical".to_string()),
                    max_bytes: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(unknown_source.code, SdkErrorCode::NotFound);

        // A real root and real thread are not interchangeable.
        let mismatched_source = runtime
            .resolve_session_file_target(
                &principal,
                &session,
                &SessionTargetFileRead {
                    path: "/tmp/turn-sb.txt".to_string(),
                    target_id: None,
                    thread_id: Some("thread-main".to_string()),
                    root_turn_id: Some("turn-sb".to_string()),
                    max_bytes: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(mismatched_source.code, SdkErrorCode::NotFound);

        let (resolved_turn, scope) = runtime
            .resolve_session_file_target(
                &principal,
                &session,
                &SessionTargetFileRead {
                    path: "/workspace/note.txt".to_string(),
                    target_id: Some("target-sandbox".to_string()),
                    thread_id: Some("thread-sb".to_string()),
                    root_turn_id: Some("turn-sb".to_string()),
                    max_bytes: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(resolved_turn.id, "target-sandbox");
        assert_eq!(scope, "thread-sb");

        // 3) Explicit target_id overrides default_target_id directly.
        let (resolved_explicit, explicit_scope) = runtime
            .resolve_session_file_target(
                &principal,
                &session,
                &SessionTargetFileRead {
                    path: "/tmp/anything.txt".to_string(),
                    target_id: Some("target-sandbox".to_string()),
                    thread_id: None,
                    root_turn_id: None,
                    max_bytes: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(resolved_explicit.id, "target-sandbox");
        assert_eq!(explicit_scope, session.id);
    }
}
