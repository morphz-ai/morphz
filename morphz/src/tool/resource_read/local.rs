use super::*;
use crate::permission::{FilesystemAccess, PathDecision, PermissionProfile};
use crate::tool::{approval_context, CURRENT_EXECUTION_TARGET_ID, CURRENT_PRINCIPAL_ID};
use serde_json::Value;
use std::collections::VecDeque;
use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom};
#[cfg(unix)]
use std::path::Component;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LEGACY_BUDGET: u64 = 512 * 1024;
const MAX_DIRECTORY_STATES: usize = 16;
const DIR_TTL: Duration = Duration::from_secs(180);
const DIR_INSPECTIONS: usize = 256;

#[derive(Default, Clone)]
pub(in crate::tool) struct LocalReader {
    dirs: Arc<Mutex<VecDeque<DirectoryScan>>>,
    pub(in crate::tool) decoders: Decoders,
}

#[derive(Clone, PartialEq, Eq)]
pub(in crate::tool) struct ReadScope {
    principal: Option<String>,
    context: String,
    session: String,
    policy: String,
    node: Option<String>,
}

impl ReadScope {
    pub(in crate::tool) fn current(policy: String) -> Self {
        let context = approval_context();
        Self {
            principal: CURRENT_PRINCIPAL_ID
                .try_with(Clone::clone)
                .unwrap_or_default(),
            context: context.context_id,
            session: context.session_id,
            policy,
            node: CURRENT_EXECUTION_TARGET_ID
                .try_with(Clone::clone)
                .unwrap_or_default(),
        }
    }
}

pub(in crate::tool) fn file_stamp(meta: &Metadata) -> (u64, String) {
    use std::time::UNIX_EPOCH;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok());
    let mut fingerprint = format!("{}:{mtime:?}", meta.len());
    #[cfg(unix)]
    {
        use std::fmt::Write as _;
        use std::os::unix::fs::MetadataExt;
        let _ = write!(
            fingerprint,
            ":{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.ctime(),
            meta.ctime_nsec()
        );
    }
    #[cfg(windows)]
    {
        use std::fmt::Write as _;
        use std::os::windows::fs::MetadataExt;
        let _ = write!(
            fingerprint,
            ":{}:{}",
            meta.creation_time(),
            meta.last_write_time()
        );
    }
    (
        meta.len(),
        format!("file:{}", digest(fingerprint.as_bytes())),
    )
}

/// Once a path is authorized, never follow a newly substituted symlink in a
/// parent or final component. O_NONBLOCK makes a substituted FIFO harmless.
#[cfg(unix)]
fn open_verified(path: &Path) -> Result<File, ReadError> {
    use nix::fcntl::{open, openat, OFlag};
    use nix::sys::stat::Mode;
    let flags = OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK;
    let mut descriptor = open("/", flags | OFlag::O_DIRECTORY, Mode::empty())?;
    let mut components = path.components().peekable();
    if components.next() != Some(Component::RootDir) {
        return Err("READ_INVALID: expected a canonical absolute path".into());
    }
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Err("READ_INVALID: non-canonical path component".into());
        };
        let flags = if components.peek().is_some() {
            flags | OFlag::O_DIRECTORY
        } else {
            flags
        };
        descriptor = openat(&descriptor, name, flags, Mode::empty())?;
    }
    Ok(File::from(descriptor))
}

#[cfg(not(unix))]
fn open_verified(path: &Path) -> Result<File, ReadError> {
    use std::os::windows::fs::OpenOptionsExt;
    // OPEN_REPARSE_POINT | BACKUP_SEMANTICS: no final link traversal and allow
    // a directory handle. The containing path is revalidated below.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x02200000)
        .open(path)?;
    let meta = file.metadata()?;
    use std::os::windows::fs::MetadataExt;
    if meta.file_attributes() & 0x400 != 0 || std::fs::canonicalize(path)? != path {
        return Err("READ_VERSION_CHANGED: the local path changed while opening".into());
    }
    Ok(file)
}

pub(in crate::tool) fn token() -> Result<String, ReadError> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes)
        .map_err(|_| "READ_UNAVAILABLE: cannot create a directory cursor")?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

struct DirectoryScan {
    created: Instant,
    scope: ReadScope,
    reference: ResourceRef,
    canonical: PathBuf,
    stack: Vec<DirectoryLevel>,
    cursor: String,
    selection: Value,
}

struct DirectoryLevel {
    relative: PathBuf,
    entries: DirectoryEntries,
    revision: String,
}

#[cfg(unix)]
struct DirectoryEntries(nix::dir::OwningIter);
#[cfg(not(unix))]
struct DirectoryEntries(std::fs::ReadDir);

impl DirectoryEntries {
    #[cfg(unix)]
    fn new(file: &File, _path: &Path) -> Result<Self, ReadError> {
        let fd: std::os::fd::OwnedFd = file.try_clone()?.into();
        Ok(Self(nix::dir::Dir::from_fd(fd)?.into_iter()))
    }
    #[cfg(not(unix))]
    fn new(_file: &File, path: &Path) -> Result<Self, ReadError> {
        Ok(Self(std::fs::read_dir(path)?))
    }
    #[cfg(unix)]
    fn next(&mut self) -> Result<Option<(std::ffi::OsString, Option<bool>)>, ReadError> {
        use nix::dir::Type;
        use std::os::unix::ffi::OsStringExt as _;
        self.0
            .next()
            .map(|entry| {
                let entry = entry?;
                Ok((
                    std::ffi::OsString::from_vec(entry.file_name().to_bytes().to_vec()),
                    match entry.file_type() {
                        Some(Type::Directory) => Some(true),
                        Some(Type::File) => Some(false),
                        _ => None,
                    },
                ))
            })
            .transpose()
    }
    #[cfg(not(unix))]
    fn next(&mut self) -> Result<Option<(std::ffi::OsString, Option<bool>)>, ReadError> {
        self.0
            .next()
            .map(|entry| {
                let entry = entry?;
                let kind = entry.file_type()?;
                Ok((
                    entry.file_name(),
                    if kind.is_dir() {
                        Some(true)
                    } else if kind.is_file() {
                        Some(false)
                    } else {
                        None
                    },
                ))
            })
            .transpose()
    }
}

impl LocalReader {
    pub(in crate::tool) async fn read(
        &self,
        request: ReadRequest,
        path: PathBuf,
        broker: &crate::permission::PermissionBroker,
        max_attachment: usize,
    ) -> Result<Box<ToolExecutionResult>, ReadError> {
        let original = broker.profile();
        if original
            .resolve_candidate(path.to_str().ok_or("READ_INVALID: non-Unicode path")?)?
            .protected
        {
            return Err("READ_FORBIDDEN: current permission protects this path".into());
        }
        let policy = broker.policy_digest();
        let scope = ReadScope::current(policy.clone());
        let this = self.clone();
        let canonical = path.clone();
        let value = run_blocking(move || {
            let file = open_verified(&canonical)?;
            let meta = file.metadata()?;
            let mut reference = request.reference();
            if reference.source == "file" {
                if let Some(node) = &scope.node {
                    reference.source = format!("workspace:{node}");
                }
            }
            let stamp = file_stamp(&meta);
            reference.check_revision(&stamp.1)?;
            let reference = reference.pinned(stamp.1.clone());
            let output = if meta.is_dir() {
                this.directory(
                    &request,
                    DirectoryAccess {
                        canonical: &canonical,
                        reference: &reference,
                        profile: &original,
                        scope,
                        file: &file,
                    },
                )
            } else if meta.is_file() {
                if request.cursor.is_some() {
                    return Err(
                        "READ_INVALID: a local file uses the returned next request, not a cursor"
                            .into(),
                    );
                }
                regular(
                    &request,
                    &reference,
                    &canonical,
                    &file,
                    stamp.0,
                    max_attachment,
                    &this.decoders,
                )
            } else {
                Err("READ_UNSUPPORTED_TYPE: only regular files and directories can be read".into())
            }?;
            if file_stamp(&file.metadata()?) != stamp
                || file_stamp(&std::fs::metadata(&canonical)?) != stamp
            {
                return Err("READ_VERSION_CHANGED: the resource changed during the read".into());
            }
            Ok(output)
        })
        .await?;
        // An effective policy change while decoding must not release content
        // that was opened under the older policy.
        if broker.policy_digest() != policy {
            return Err("READ_FORBIDDEN: permissions changed while reading".into());
        }
        Ok(value)
    }

    fn directory(
        &self,
        request: &ReadRequest,
        access: DirectoryAccess<'_>,
    ) -> Result<Box<ToolExecutionResult>, ReadError> {
        let DirectoryAccess {
            canonical,
            reference,
            profile,
            scope,
            file,
        } = access;
        if !matches!(request.view, ReadView::Entries | ReadView::Auto) {
            if request.view == ReadView::Metadata {
                request.select.only(&[])?;
                return result(observation(
                    reference,
                    "metadata",
                    json!({"kind":"directory","available_views":["entries","metadata"]}),
                    None,
                ));
            }
            return Err("READ_UNSUPPORTED_VIEW: read a directory with entries or metadata".into());
        }
        if request.has_file_selectors() {
            return Err(
                "READ_INVALID: use the directory's entries cursor, not file selectors".into(),
            );
        }
        let select = &request.select;
        select.only(&[
            "limit",
            "recursive",
            "glob",
            "include_hidden",
            "include_directories",
        ])?;
        let recursive = select.recursive.unwrap_or(false);
        let discovery = recursive || select.glob.is_some();
        let include_dirs = select.include_directories.unwrap_or(!discovery);
        let hidden = select.include_hidden.unwrap_or(!discovery);
        let glob = select.glob.as_deref().unwrap_or("**/*");
        let pattern = glob::Pattern::new(glob)
            .map_err(|e| format!("READ_INVALID_SELECTION: invalid glob: {e}"))?;
        let limit = select.limit(if discovery { 500 } else { 25 }, 2000);
        let selection = serde_json::to_value(select)?;
        // Bind the entire query, authorization and revision to a single-use
        // cursor. A page resumes at its iterator, without replaying the tree.
        let mut scan = if let Some(cursor) = &request.cursor {
            let mut scans = self
                .dirs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            scans.retain(|scan| scan.created.elapsed() < DIR_TTL);
            let index = scans
                .iter()
                .position(|scan| {
                    scan.cursor == *cursor
                        && scan.scope == scope
                        && scan.reference == *reference
                        && scan.canonical == canonical
                        && scan.selection == selection
                        && request.reference().revision.is_some()
                })
                .ok_or("READ_STALE_CURSOR: restart from the first directory page")?;
            scans.remove(index).expect("cursor refers to a live scan")
        } else {
            DirectoryScan {
                created: Instant::now(),
                scope: scope.clone(),
                reference: reference.clone(),
                canonical: canonical.to_owned(),
                stack: vec![DirectoryLevel {
                    entries: DirectoryEntries::new(file, canonical)?,
                    relative: PathBuf::new(),
                    revision: file_stamp(&file.metadata()?).1,
                }],
                cursor: String::new(),
                selection,
            }
        };
        for level in scan.stack.iter().skip(1) {
            let reopened = open_verified(&canonical.join(&level.relative))?;
            if file_stamp(&reopened.metadata()?).1 != level.revision {
                return Err("READ_STALE_CURSOR: a traversed directory changed".into());
            }
        }
        let mut entries = Vec::new();
        let mut content_bytes = 0;
        let mut visited = 0;
        for _ in 0..DIR_INSPECTIONS {
            let Some(level) = scan.stack.last_mut() else {
                break;
            };
            let Some((name, _)) = level.entries.next()? else {
                scan.stack.pop();
                continue;
            };
            let Some(name) = name.to_str().filter(|s| {
                !matches!(*s, "." | "..")
                    && (hidden || !s.starts_with('.'))
                    && !s.chars().any(char::is_control)
            }) else {
                continue;
            };
            let relative = level.relative.join(name);
            let child = canonical.join(&relative);
            if !child.to_str().is_some_and(|path| {
                matches!(
                    profile.inspect_path(path, FilesystemAccess::Read),
                    Ok(PathDecision::Allowed(_))
                )
            }) {
                continue;
            }
            let meta = std::fs::symlink_metadata(&child)?;
            if !meta.is_dir() && !meta.is_file() {
                continue;
            }
            visited += 1;
            if recursive && meta.is_dir() {
                if scan.stack.len() >= 128 {
                    return Err(
                        "READ_INPUT_LIMIT: directory nesting exceeds traversal budget".into(),
                    );
                }
                let subdir = open_verified(&child)?;
                scan.stack.push(DirectoryLevel {
                    relative: relative.clone(),
                    revision: file_stamp(&subdir.metadata()?).1,
                    entries: DirectoryEntries::new(&subdir, &child)?,
                });
            }
            let rel = relative
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/");
            if (meta.is_dir() && !include_dirs)
                || !crate::tool::filesystem::matches_glob(&pattern, glob, &rel)
            {
                continue;
            }
            let child_id = Path::new(&reference.id).join(&relative);
            let entry = json!({"name":name, "path":rel,"kind":if meta.is_dir() {"directory"} else {"file"},
                "bytes":meta.len(), "ref":ResourceRef::new(&reference.source, child_id.to_string_lossy())});
            content_bytes += serde_json::to_vec(&entry)?.len();
            entries.push(entry);
            if entries.len() >= limit || content_bytes >= PAGE_BUDGET / 2 {
                break;
            }
        }
        let next = if scan.stack.is_empty() {
            None
        } else {
            scan.cursor = token()?;
            scan.created = Instant::now();
            let next =
                json!({"ref":reference,"view":"entries","select":select,"cursor":scan.cursor});
            let mut scans = self
                .dirs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if scans.len() >= MAX_DIRECTORY_STATES {
                scans.pop_front();
            }
            scans.push_back(scan);
            Some(next)
        };
        result(observation(
            reference,
            "entries",
            json!({"root":reference.id,"glob":glob,"count":entries.len(),"visited":visited,
                "truncated":next.is_some(),"entries":entries,"order":"source_iterator"}),
            next,
        ))
    }
}

struct DirectoryAccess<'a> {
    canonical: &'a Path,
    reference: &'a ResourceRef,
    profile: &'a PermissionProfile,
    scope: ReadScope,
    file: &'a File,
}

fn read_span(mut file: &File, start: u64, length: usize) -> Result<Vec<u8>, ReadError> {
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::with_capacity(length);
    file.take(length as u64).read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn regular(
    request: &ReadRequest,
    reference: &ResourceRef,
    path: &Path,
    file: &File,
    size: u64,
    max_attachment: usize,
    decoders: &Decoders,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    if request.view == ReadView::Bytes {
        request.select.only(&["byte_offset", "limit"])?;
        let start = request.select.byte_offset.unwrap_or(0);
        if start > size {
            return Err("READ_RANGE: byte offset outside the file".into());
        }
        let limit = request.select.limit(256, 1024);
        let bytes = read_span(file, start, limit)?;
        let end = start + bytes.len() as u64;
        return result(observation(
            reference,
            "bytes",
            json!({"start_byte":start,"end_byte":end,"hex":hex(&bytes),"size_bytes":size}),
            (end < size).then(|| {
                continuation(reference, "bytes", json!({"byte_offset":end,"limit":limit}))
            }),
        ));
    }
    let prefix = read_span(file, 0, 512)?;
    let kind = format(name, &prefix, None);
    if decoders.has(name, kind) {
        if size > INPUT_BUDGET as u64 {
            return Err(
                "READ_INPUT_LIMIT: resource exceeds the format decoder input budget".into(),
            );
        }
        if request.has_file_selectors() {
            return Err(
                "READ_INVALID_SELECTION: use the registered decoder's view and select fields"
                    .into(),
            );
        }
        let bytes = read_span(file, 0, INPUT_BUDGET + 1)?;
        return read_pinned_bytes(
            reference,
            name,
            None,
            request,
            bytes,
            max_attachment,
            decoders,
        );
    }
    let text = matches!(kind, Format::Text | Format::Json);
    if request.legacy_for(kind) && size <= LEGACY_BUDGET {
        let bytes = read_span(file, 0, LEGACY_BUDGET as usize + 1)?;
        if bytes.len() > LEGACY_BUDGET as usize {
            return Err("READ_INPUT_LIMIT: resource exceeds the selected reader's budget".into());
        }
        return super::super::filesystem::legacy_text_result(request, name, bytes, None);
    }
    if kind != Format::Image && request.has_file_selectors() {
        return Err("READ_INPUT_LIMIT: legacy character, line and digest selectors require a small UTF-8 file; use a byte-positioned next request to page a large file".into());
    }
    if matches!(kind, Format::Csv | Format::Tsv)
        && matches!(request.view, ReadView::Auto | ReadView::Rows)
    {
        return super::documents::read_seekable_rows(reference, kind, request, file, size);
    }
    if kind == Format::Zip
        && matches!(
            request.view,
            ReadView::Auto | ReadView::Entries | ReadView::Metadata
        )
    {
        return super::documents::read_seekable_zip(
            reference,
            request,
            file,
            size,
            max_attachment.min(OUTPUT_MEDIA_BUDGET),
        );
    }
    if request.view == ReadView::Metadata
        && matches!(
            kind,
            Format::Text | Format::Unknown | Format::Json | Format::Csv | Format::Tsv
        )
    {
        request.select.only(&[])?;
        return result(observation(
            reference,
            "metadata",
            json!({"name":name,"size_bytes":size,
            "semantic_reader_available":kind!=Format::Unknown,"available_views":match kind {
                Format::Unknown=>vec!["metadata","bytes"], Format::Json=>vec!["metadata","text","json","bytes"],
                Format::Csv|Format::Tsv=>vec!["metadata","rows","text","bytes"], _=>vec!["metadata","text","bytes"],
            }}),
            None,
        ));
    }
    if request.view == ReadView::Metadata && kind == Format::Image {
        let header = read_span(file, 0, IMAGE_HEADER_BUDGET)?;
        return image_read(reference, name, &header, size, request, max_attachment);
    }
    if text && matches!(request.view, ReadView::Auto | ReadView::Text) {
        request.select.only(&["byte_offset", "offset", "limit"])?;
        if request.select.offset.is_some() {
            if request.select.byte_offset.is_some() || size > LEGACY_BUDGET {
                return Err(
                    "READ_RANGE: large text is selected by byte_offset, not character offset"
                        .into(),
                );
            }
            let bytes = read_span(file, 0, LEGACY_BUDGET as usize + 1)?;
            return text_page(
                reference,
                std::str::from_utf8(&bytes)?,
                &request.select,
                "text",
                Value::Null,
            );
        }
        let start = request.select.byte_offset.unwrap_or(0);
        if start > size {
            return Err("READ_RANGE: text byte offset outside the file".into());
        }
        let limit = request.select.limit(8000, 12000);
        let bytes = read_span(file, start, PAGE_BUDGET + 4)?;
        let decoded = match std::str::from_utf8(&bytes) {
            Ok(whole)=>whole,
            Err(e) if e.error_len().is_none() && start+(bytes.len() as u64)<size => std::str::from_utf8(&bytes[..e.valid_up_to()])?,
            Err(_)=>return Err("READ_UNSUPPORTED_TYPE: the selected range is not aligned valid UTF-8; use the returned next or byte view".into()),
        };
        let (body, _, _) = window(decoded, 0, limit)?;
        let end = start + body.len() as u64;
        return result(observation(
            reference,
            "text",
            json!({"text":body,"start_byte":start,"end_byte":end,"size_bytes":size}),
            (end < size)
                .then(|| continuation(reference, "text", json!({"byte_offset":end,"limit":limit}))),
        ));
    }
    if kind == Format::Pdf {
        if size > super::pdf::LOCAL_PDF_INPUT_BUDGET as u64 {
            return Err("READ_INPUT_LIMIT: native PDF reader has a 64 MiB source limit; use bytes view for larger files".into());
        }
        let bytes = read_span(file, 0, super::pdf::LOCAL_PDF_INPUT_BUDGET + 1)?;
        if bytes.len() > super::pdf::LOCAL_PDF_INPUT_BUDGET {
            return Err("READ_INPUT_LIMIT: native PDF reader has a 64 MiB source limit; use bytes view for larger files".into());
        }
        return super::pdf::read(
            reference,
            request,
            bytes,
            size,
            max_attachment.min(OUTPUT_MEDIA_BUDGET),
        );
    }
    if matches!(kind, Format::Video | Format::Audio) {
        if size > 2 * 1024 * 1024 * 1024 {
            return Err("READ_INPUT_LIMIT: seekable native document/media readers have a 2 GiB source limit".into());
        }
        return super::media::read_local(
            reference,
            request,
            super::media::LocalMedia {
                name,
                format: kind,
                header: &prefix,
                file,
                size,
            },
            max_attachment.min(OUTPUT_MEDIA_BUDGET),
        );
    }
    if size > INPUT_BUDGET as u64 {
        return Err("READ_INPUT_LIMIT: the format reader cannot access this resource within its 32 MiB input budget; metadata/bytes are available where supported".into());
    }
    let bytes = read_span(file, 0, INPUT_BUDGET + 1)?;
    // The descriptor version, not a content hash of every file, is the
    // local continuation key. Decode the authorized bytes with that identity.
    read_pinned_bytes(
        reference,
        name,
        None,
        request,
        bytes,
        max_attachment,
        decoders,
    )
}
