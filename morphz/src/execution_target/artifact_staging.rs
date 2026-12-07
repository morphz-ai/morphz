use super::managed_ssh_auth::{ManagedSshAuthentication, ManagedSshEndpoint};
use super::managed_ssh_backend::{
    managed_ssh_command, run_managed_ssh_output, sanitize_transfer_id,
    validate_remote_artifact_path,
};
use super::routing_and_policy::{shell_quote_remote_path, EdgeArtifactPayloadKind};
use super::TargetExecutionError;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::path::{Component, Path};
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum StagedArtifactKind {
    File,
    DirectoryArchive,
}

impl From<StagedArtifactKind> for EdgeArtifactPayloadKind {
    fn from(value: StagedArtifactKind) -> Self {
        match value {
            StagedArtifactKind::File => Self::File,
            StagedArtifactKind::DirectoryArchive => Self::DirectoryArchive,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct StagedArtifact {
    #[serde(alias = "bytes_transferred")]
    pub(super) payload_size_bytes: u64,
    #[serde(alias = "digest")]
    pub(super) payload_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) logical_size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) logical_digest: Option<String>,
    pub(super) kind: StagedArtifactKind,
}

impl StagedArtifact {
    pub(super) fn logical_size_bytes(&self) -> u64 {
        self.logical_size_bytes.unwrap_or(self.payload_size_bytes)
    }

    pub(super) fn logical_digest(&self) -> &str {
        self.logical_digest
            .as_deref()
            .unwrap_or(&self.payload_digest)
    }
}

pub(super) fn staged_artifact_metadata_path(spool: &Path) -> PathBuf {
    spool.with_extension("metadata.json")
}

pub(super) async fn persist_staged_artifact_metadata(
    spool: &Path,
    artifact: &StagedArtifact,
) -> Result<(), TargetExecutionError> {
    let path = staged_artifact_metadata_path(spool);
    let partial = path.with_extension("json.partial");
    tokio::fs::write(&partial, serde_json::to_vec(artifact)?).await?;
    tokio::fs::rename(partial, path).await?;
    Ok(())
}

pub(super) async fn reusable_staged_artifact(
    spool: &Path,
) -> Result<Option<StagedArtifact>, TargetExecutionError> {
    if !tokio::fs::try_exists(spool).await? {
        return Ok(None);
    }
    let metadata_path = staged_artifact_metadata_path(spool);
    if !tokio::fs::try_exists(&metadata_path).await? {
        // Stages written by an older Runtime did not record their content
        // kind. They cannot be safely interpreted as a directory archive.
        tokio::fs::remove_file(spool).await?;
        return Ok(None);
    }
    let artifact: StagedArtifact = serde_json::from_slice(&tokio::fs::read(&metadata_path).await?)?;
    let (size, digest) = hash_file(spool).await?;
    let directory_identity_available = artifact.kind != StagedArtifactKind::DirectoryArchive
        || (artifact.logical_size_bytes.is_some() && artifact.logical_digest.is_some());
    if size == artifact.payload_size_bytes
        && digest == artifact.payload_digest
        && directory_identity_available
    {
        Ok(Some(artifact))
    } else {
        let _ = tokio::fs::remove_file(spool).await;
        let _ = tokio::fs::remove_file(metadata_path).await;
        Ok(None)
    }
}

pub(super) async fn spool_local_artifact(
    source: &std::path::Path,
    spool: &std::path::Path,
    profile: &crate::permission::PermissionProfile,
) -> Result<StagedArtifact, TargetExecutionError> {
    profile.enforce_transfer_tree(source, source)?;
    if let Some(artifact) = reusable_staged_artifact(spool).await? {
        return Ok(artifact);
    }
    let metadata = tokio::fs::symlink_metadata(source).await?;
    if metadata.is_dir() {
        return create_canonical_directory_archive(source, spool).await;
    }
    if !metadata.is_file() {
        return Err(format!(
            "Artifact source '{}' is neither a regular file nor a directory",
            source.display()
        )
        .into());
    }
    // A completed deterministic stage is reusable after Runtime restart. The
    // digest check below also protects against partial/foreign contents.
    let partial = spool.with_extension("partial");
    let _ = tokio::fs::remove_file(&partial).await;
    let mut reader = tokio::fs::File::open(source).await?;
    let mut writer = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&partial)
        .await?;
    crate::artifact::report_artifact_bytes("staging_source", 0, Some(metadata.len()));
    let (size, digest) = copy_and_hash(
        &mut reader,
        &mut writer,
        Some("staging_source"),
        Some(metadata.len()),
    )
    .await?;
    writer.flush().await?;
    writer.sync_data().await?;
    drop(writer);
    tokio::fs::rename(&partial, spool).await?;
    let artifact = StagedArtifact {
        payload_size_bytes: size,
        payload_digest: digest.clone(),
        logical_size_bytes: Some(size),
        logical_digest: Some(digest),
        kind: StagedArtifactKind::File,
    };
    persist_staged_artifact_metadata(spool, &artifact).await?;
    Ok(artifact)
}

pub(super) async fn download_managed_ssh_artifact(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
    remote_path: &str,
    spool: &std::path::Path,
) -> Result<StagedArtifact, TargetExecutionError> {
    validate_remote_artifact_path(remote_path)?;
    if let Some(artifact) = reusable_staged_artifact(spool).await? {
        return Ok(artifact);
    }
    let probe = format!(
        "if test -f {path}; then printf file; elif test -d {path}; then printf directory; else exit 44; fi",
        path = shell_quote_remote_path(remote_path)
    );
    let probe_output = run_managed_ssh_output(endpoint, authentication, &probe).await?;
    if !probe_output.status.success() {
        return Err(format!(
            "Managed SSH Artifact source '{}' does not exist or has an unsupported type",
            remote_path
        )
        .into());
    }
    let kind = match String::from_utf8(probe_output.stdout)?.as_str() {
        "file" => StagedArtifactKind::File,
        "directory" => StagedArtifactKind::DirectoryArchive,
        _ => return Err("Managed SSH Artifact type probe returned an unknown result".into()),
    };
    let remote = match kind {
        StagedArtifactKind::File => {
            format!(
                "set -eu; cat -- {path}",
                path = shell_quote_remote_path(remote_path)
            )
        }
        StagedArtifactKind::DirectoryArchive => format!(
            "set -eu; command -v tar >/dev/null 2>&1; tar -C {path} -cf - .",
            path = shell_quote_remote_path(remote_path)
        ),
    };
    let partial = spool.with_extension("partial");
    let _ = tokio::fs::remove_file(&partial).await;
    let mut prepared = managed_ssh_command(endpoint, authentication, &remote)?;
    prepared
        .command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = prepared.command.spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or("SSH download is missing stdout")?;
    let mut writer = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&partial)
        .await?;
    let (size, digest) = copy_and_hash(&mut stdout, &mut writer, Some("downloading"), None).await?;
    writer.flush().await?;
    writer.sync_data().await?;
    let output = child.wait_with_output().await?;
    if !output.status.success() {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(format!(
            "Managed SSH failed to read '{}': {}",
            remote_path,
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    match kind {
        StagedArtifactKind::File => {
            tokio::fs::rename(&partial, spool).await?;
            let artifact = StagedArtifact {
                payload_size_bytes: size,
                payload_digest: digest.clone(),
                logical_size_bytes: Some(size),
                logical_digest: Some(digest),
                kind,
            };
            persist_staged_artifact_metadata(spool, &artifact).await?;
            Ok(artifact)
        }
        StagedArtifactKind::DirectoryArchive => {
            // A remote tar stream may contain host-specific metadata/order.
            // Normalize it into the same canonical representation used for a
            // local directory before assigning the Artifact digest.
            let normalized = normalize_directory_archive(&partial, spool).await;
            let _ = tokio::fs::remove_file(&partial).await;
            normalized
        }
    }
}

pub(super) async fn create_canonical_directory_archive(
    source: &Path,
    spool: &Path,
) -> Result<StagedArtifact, TargetExecutionError> {
    let (logical_size_bytes, logical_digest) =
        crate::artifact::inspect_local_directory_artifact(source).await?;
    let source = source.to_path_buf();
    let partial = spool.with_extension("partial");
    let _ = tokio::fs::remove_file(&partial).await;
    crate::artifact::report_artifact_bytes("archiving_directory", 0, None);
    let build_path = partial.clone();
    tokio::task::spawn_blocking(move || build_canonical_directory_archive(&source, &build_path))
        .await
        .map_err(|error| format!("Artifact-directory archive worker failed: {error}"))??;
    tokio::fs::rename(&partial, spool).await?;
    let (size, digest) = hash_file(spool).await?;
    crate::artifact::report_artifact_bytes("archiving_directory", size, Some(size));
    let artifact = StagedArtifact {
        payload_size_bytes: size,
        payload_digest: digest,
        logical_size_bytes: Some(logical_size_bytes),
        logical_digest: Some(logical_digest),
        kind: StagedArtifactKind::DirectoryArchive,
    };
    persist_staged_artifact_metadata(spool, &artifact).await?;
    Ok(artifact)
}

/// Build the deterministic byte-channel representation of a target-local
/// directory. The returned digest/size describe the archive bytes only; the
/// logical directory digest remains the one produced by the local transfer
/// Tool Receipt.
pub(crate) async fn stage_edge_directory_archive(
    source: &Path,
    spool: &Path,
) -> Result<(u64, String), TargetExecutionError> {
    let artifact = create_canonical_directory_archive(source, spool).await?;
    Ok((artifact.payload_size_bytes, artifact.payload_digest))
}

/// Safely materialize a canonical directory payload before the ordinary
/// target-local transfer Tool runs. Archive entries and symlink targets are
/// validated by `extract_directory_archive`; the caller must still run the
/// normal PermissionBroker for the final source/destination paths.
pub(crate) async fn materialize_edge_directory_archive(
    archive: &Path,
    destination: &Path,
) -> Result<(), TargetExecutionError> {
    let _ = tokio::fs::remove_dir_all(destination).await;
    tokio::fs::create_dir_all(destination).await?;
    let archive = archive.to_path_buf();
    let destination_for_extract = destination.to_path_buf();
    let result = tokio::task::spawn_blocking(move || {
        extract_directory_archive(&archive, &destination_for_extract)
    })
    .await
    .map_err(|error| format!("Artifact-directory extract worker failed: {error}"))?;
    if let Err(error) = result {
        let _ = tokio::fs::remove_dir_all(destination).await;
        return Err(error);
    }
    Ok(())
}

pub(super) async fn normalize_directory_archive(
    input: &Path,
    spool: &Path,
) -> Result<StagedArtifact, TargetExecutionError> {
    let tree = spool.with_extension("normalize-tree");
    let _ = tokio::fs::remove_dir_all(&tree).await;
    tokio::fs::create_dir(&tree).await?;
    let input = input.to_path_buf();
    let tree_for_extract = tree.clone();
    let extracted =
        tokio::task::spawn_blocking(move || extract_directory_archive(&input, &tree_for_extract))
            .await
            .map_err(|error| format!("Artifact-directory normalization worker failed: {error}"))?;
    if let Err(error) = extracted {
        let _ = tokio::fs::remove_dir_all(&tree).await;
        return Err(error);
    }
    let result = create_canonical_directory_archive(&tree, spool).await;
    let _ = tokio::fs::remove_dir_all(&tree).await;
    result
}

pub(super) fn build_canonical_directory_archive(
    source: &Path,
    destination: &Path,
) -> Result<(), TargetExecutionError> {
    let mut entries = walkdir::WalkDir::new(source)
        .follow_links(false)
        .min_depth(1)
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?;
    entries.sort_by(|left, right| left.path().cmp(right.path()));
    let output = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(destination)?;
    let mut archive = tar::Builder::new(output);
    archive.mode(tar::HeaderMode::Deterministic);
    for entry in entries {
        let relative = entry.path().strip_prefix(source)?;
        validate_archive_relative_path(relative)?;
        let metadata = std::fs::symlink_metadata(entry.path())?;
        let mut header = tar::Header::new_gnu();
        header.set_path(relative)?;
        header.set_uid(0);
        header.set_gid(0);
        header.set_mtime(0);
        if metadata.is_dir() {
            header.set_entry_type(tar::EntryType::Directory);
            header.set_mode(0o755);
            header.set_size(0);
            header.set_cksum();
            archive.append(&header, std::io::empty())?;
        } else if metadata.is_file() {
            header.set_entry_type(tar::EntryType::Regular);
            header.set_mode(canonical_file_mode(&metadata));
            header.set_size(metadata.len());
            header.set_cksum();
            let mut file = std::fs::File::open(entry.path())?;
            archive.append(&header, &mut file)?;
        } else if metadata.file_type().is_symlink() {
            let target = std::fs::read_link(entry.path())?;
            validate_archive_link_target(&target)?;
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_mode(0o777);
            header.set_size(0);
            header.set_link_name(target)?;
            header.set_cksum();
            archive.append(&header, std::io::empty())?;
        } else {
            return Err(format!(
                "Artifact directory contains unsupported file type: '{}'",
                entry.path().display()
            )
            .into());
        }
    }
    archive.finish()?;
    let output = archive.into_inner()?;
    output.sync_all()?;
    Ok(())
}

pub(super) fn extract_directory_archive(
    source: &Path,
    destination: &Path,
) -> Result<(), TargetExecutionError> {
    let file = std::fs::File::open(source)?;
    let mut archive = tar::Archive::new(file);
    archive.set_preserve_permissions(true);
    archive.set_preserve_mtime(false);
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        validate_archive_relative_path(&path)?;
        let kind = entry.header().entry_type();
        if !(kind.is_file() || kind.is_dir() || kind.is_symlink()) {
            return Err(format!(
                "Artifact directory archive contains unsupported entry: '{}'",
                path.display()
            )
            .into());
        }
        if kind.is_symlink() {
            let target = entry
                .link_name()?
                .ok_or("Artifact-directory symlink is missing its target")?;
            validate_archive_link_target(&target)?;
        }
        if !entry.unpack_in(destination)? {
            return Err(format!(
                "Artifact-directory archive entry escapes its boundary: '{}'",
                path.display()
            )
            .into());
        }
    }
    Ok(())
}

pub(super) fn validate_archive_relative_path(path: &Path) -> Result<(), TargetExecutionError> {
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(format!(
            "Artifact directory archive path is unsafe: '{}'",
            path.display()
        )
        .into());
    }
    Ok(())
}

pub(super) fn validate_archive_link_target(path: &Path) -> Result<(), TargetExecutionError> {
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(format!(
            "Artifact directory symlink target is unsafe: '{}'",
            path.display()
        )
        .into());
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn canonical_file_mode(metadata: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    if metadata.permissions().mode() & 0o111 != 0 {
        0o755
    } else {
        0o644
    }
}

#[cfg(not(unix))]
pub(super) fn canonical_file_mode(_metadata: &std::fs::Metadata) -> u32 {
    0o644
}

pub(super) async fn hash_file(
    path: &std::path::Path,
) -> Result<(u64, String), TargetExecutionError> {
    let mut reader = tokio::fs::File::open(path).await?;
    let mut sink = tokio::io::sink();
    copy_and_hash(&mut reader, &mut sink, None, None).await
}

pub(super) async fn copy_and_hash<R, W>(
    reader: &mut R,
    writer: &mut W,
    progress_phase: Option<&str>,
    total_bytes: Option<u64>,
) -> Result<(u64, String), TargetExecutionError>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut hasher = Sha256::new();
    let mut size = 0_u64;
    let mut buffer = vec![0_u8; 128 * 1024];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        writer.write_all(&buffer[..count]).await?;
        hasher.update(&buffer[..count]);
        size = size.saturating_add(count as u64);
        if let Some(phase) = progress_phase {
            crate::artifact::report_artifact_bytes(phase, size, total_bytes);
        }
    }
    Ok((size, format!("sha256:{:x}", hasher.finalize())))
}

pub(super) async fn publish_spooled_local_artifact(
    request: &crate::artifact::ArtifactTransferRequest,
    spool: &std::path::Path,
    destination: &std::path::Path,
    kind: StagedArtifactKind,
    profile: &crate::permission::PermissionProfile,
) -> Result<(), TargetExecutionError> {
    if destination.exists() {
        profile.enforce_transfer_tree(destination, destination)?;
    }
    match kind {
        StagedArtifactKind::File => {
            profile.enforce_transfer_tree(spool, destination)?;
            publish_spooled_local_file(request, spool, destination).await
        }
        StagedArtifactKind::DirectoryArchive => {
            publish_spooled_local_directory(request, spool, destination, profile).await
        }
    }
}

pub(super) async fn publish_spooled_local_file(
    request: &crate::artifact::ArtifactTransferRequest,
    spool: &std::path::Path,
    destination: &std::path::Path,
) -> Result<(), TargetExecutionError> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or("Artifact destination has no parent directory")?;
    if !tokio::fs::metadata(parent).await?.is_dir() {
        return Err(format!(
            "Artifact destination parent path '{}' is not a directory",
            parent.display()
        )
        .into());
    }
    if request.overwrite == crate::artifact::ArtifactOverwritePolicy::Deny
        && tokio::fs::try_exists(destination).await?
    {
        let (_, staged_digest) = hash_file(spool).await?;
        let (_, destination_digest) = hash_file(destination).await?;
        return if staged_digest == destination_digest {
            Ok(())
        } else {
            Err(format!(
                "Artifact destination '{}' already exists with different content",
                destination.display()
            )
            .into())
        };
    }
    let temporary = parent.join(format!(
        ".morphz-transfer-{}-{}.part",
        sanitize_transfer_id(&request.transfer_id),
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    tokio::fs::copy(spool, &temporary).await?;
    let mut cleanup = LocalTransferStagingGuard::new(temporary.clone());
    crate::artifact::mark_artifact_transfer_side_effect().await?;
    match request.overwrite {
        crate::artifact::ArtifactOverwritePolicy::Deny => {
            tokio::fs::hard_link(&temporary, destination).await?;
            tokio::fs::remove_file(&temporary).await?;
        }
        crate::artifact::ArtifactOverwritePolicy::Replace => {
            if cfg!(windows) && tokio::fs::try_exists(destination).await? {
                tokio::fs::remove_file(destination).await?;
            }
            tokio::fs::rename(&temporary, destination).await?;
        }
    }
    cleanup.disarm();
    Ok(())
}

pub(super) async fn publish_spooled_local_directory(
    request: &crate::artifact::ArtifactTransferRequest,
    spool: &Path,
    destination: &Path,
    profile: &crate::permission::PermissionProfile,
) -> Result<(), TargetExecutionError> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or("Artifact-directory destination has no parent directory")?;
    tokio::fs::create_dir_all(parent).await?;
    if !tokio::fs::metadata(parent).await?.is_dir() {
        return Err(format!(
            "Artifact destination parent path '{}' is not a directory",
            parent.display()
        )
        .into());
    }
    if request.overwrite == crate::artifact::ArtifactOverwritePolicy::Deny
        && tokio::fs::try_exists(destination).await?
    {
        if !tokio::fs::metadata(destination).await?.is_dir() {
            return Err(format!(
                "Artifact destination '{}' already exists and is not a directory",
                destination.display()
            )
            .into());
        }
        let (_, expected) = hash_file(spool).await?;
        let actual = canonical_directory_digest(destination).await?;
        return if actual == expected {
            Ok(())
        } else {
            Err(format!(
                "Artifact directory destination '{}' already exists with different content",
                destination.display()
            )
            .into())
        };
    }

    let temporary = parent.join(format!(
        ".morphz-transfer-{}-{}.tree",
        sanitize_transfer_id(&request.transfer_id),
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    tokio::fs::create_dir(&temporary).await?;
    let mut cleanup = LocalTransferStagingGuard::directory(temporary.clone());
    let archive = spool.to_path_buf();
    let tree = temporary.clone();
    tokio::task::spawn_blocking(move || extract_directory_archive(&archive, &tree))
        .await
        .map_err(|error| format!("Artifact-directory extract worker failed: {error}"))??;
    profile.enforce_transfer_tree(&temporary, destination)?;
    crate::artifact::report_artifact_bytes("publishing_directory", 1, Some(1));

    crate::artifact::mark_artifact_transfer_side_effect().await?;
    match request.overwrite {
        crate::artifact::ArtifactOverwritePolicy::Deny => {
            tokio::fs::rename(&temporary, destination).await?;
        }
        crate::artifact::ArtifactOverwritePolicy::Replace => {
            if tokio::fs::try_exists(destination).await? {
                let backup = parent.join(format!(
                    ".morphz-transfer-{}-{}.backup",
                    sanitize_transfer_id(&request.transfer_id),
                    Utc::now().timestamp_nanos_opt().unwrap_or_default()
                ));
                tokio::fs::rename(destination, &backup).await?;
                match tokio::fs::rename(&temporary, destination).await {
                    Ok(()) => tokio::fs::remove_dir_all(backup).await?,
                    Err(error) => {
                        let _ = tokio::fs::rename(&backup, destination).await;
                        return Err(error.into());
                    }
                }
            } else {
                tokio::fs::rename(&temporary, destination).await?;
            }
        }
    }
    cleanup.disarm();
    Ok(())
}

pub(super) async fn canonical_directory_digest(
    path: &Path,
) -> Result<String, TargetExecutionError> {
    let parent = path
        .parent()
        .ok_or("Artifact directory has no parent directory")?;
    let archive = parent.join(format!(
        ".morphz-directory-digest-{}.tar",
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    let source = path.to_path_buf();
    let output = archive.clone();
    tokio::task::spawn_blocking(move || build_canonical_directory_archive(&source, &output))
        .await
        .map_err(|error| format!("Artifact-directory digest worker failed: {error}"))??;
    let result = hash_file(&archive).await.map(|(_, digest)| digest);
    let _ = tokio::fs::remove_file(archive).await;
    result
}

pub(super) struct LocalTransferStagingGuard {
    pub(super) path: PathBuf,
    pub(super) directory: bool,
    pub(super) armed: bool,
}

impl LocalTransferStagingGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            directory: false,
            armed: true,
        }
    }

    fn directory(path: PathBuf) -> Self {
        Self {
            path,
            directory: true,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for LocalTransferStagingGuard {
    fn drop(&mut self) {
        if self.armed {
            if self.directory {
                let _ = std::fs::remove_dir_all(&self.path);
            } else {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}
