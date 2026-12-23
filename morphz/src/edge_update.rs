use base64::Engine as _;
use futures_util::StreamExt;
use reqwest::Url;
use ring::signature;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::error::Error;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

pub type EdgeUpdateError = Box<dyn Error + Send + Sync>;

pub const EDGE_RELEASE_TARGET_HEADER: &str = "x-morphz-edge-release-target";
pub const EDGE_LATEST_SHA256_HEADER: &str = "x-morphz-edge-latest-sha256";
pub const DEFAULT_EDGE_SERVER_URL: &str = "https://morphz.cloud/edge";

const AUTO_UPDATE_ENV: &str = "MORPHZ_EDGE_AUTO_UPDATE";
const MAX_RELEASE_MANIFEST_BYTES: usize = 64 * 1024;
const MAX_RELEASE_SIGNATURE_BYTES: usize = 128;
const MAX_RELEASE_PUBLIC_KEY_BYTES: u64 = 4096;
const RELEASE_PUBLIC_KEY_FILE: &str = "release-public-key.pem";
const MAX_EDGE_BINARY_BYTES: u64 = 256 * 1024 * 1024;
const SELF_CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const UPDATE_LAST_FILE: &str = "auto-update-last.json";
const UPDATE_LOCK_FILE: &str = ".morphz-edge-update.lock";
const PREV_BACKUP_NAME: &str = ".morphz-edge.prev";
const CRASH_LOOP_WINDOW_SECS: i64 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoUpdateEnvOverride {
    Disabled,
    Enabled,
    Force,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoUpdateEligibility {
    Eligible,
    DisabledByUser,
    DisabledInSandbox,
    NotStandaloneEdgeBinary,
    DevBuildDirectory,
    UnsupportedPlatform,
    NotWritable(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AutoUpdateSentinel {
    pub target_sha256: String,
    pub previous_sha256: String,
    pub installed_at_unix: i64,
}

#[derive(Debug)]
pub struct StagedEdgeBinary {
    pub temp_path: PathBuf,
    pub target_exe: PathBuf,
    pub sha256: String,
    cleanup_on_drop: bool,
}

impl StagedEdgeBinary {
    pub fn keep_or_disarm(&mut self) {
        self.cleanup_on_drop = false;
    }
}

impl Drop for StagedEdgeBinary {
    fn drop(&mut self) {
        if self.cleanup_on_drop {
            let _ = fs::remove_file(&self.temp_path);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EdgeUpdateCheckReport {
    pub status: String,
    pub target: String,
    pub executable: String,
    pub current_sha256: String,
    pub remote_sha256: String,
    pub updated: bool,
}

pub fn current_edge_release_target() -> Option<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("darwin-arm64")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some("darwin-amd64")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some("linux-amd64")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Some("linux-arm64")
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some("windows-amd64")
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        Some("windows-arm64")
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64")
    )))]
    {
        None
    }
}

pub fn is_valid_sha256_hex(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() == 64 && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn normalize_sha256_hex(raw: &str) -> Option<String> {
    let token = raw.split_whitespace().next()?.trim();
    if is_valid_sha256_hex(token) {
        Some(token.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn compute_file_sha256(path: &Path) -> Result<String, EdgeUpdateError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

pub fn is_standalone_edge_executable(exe_path: &Path) -> bool {
    exe_path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .is_some_and(|stem| stem == "morphz-edge")
}

pub fn is_cargo_dev_build_path(exe_path: &Path) -> bool {
    let mut prev: Option<&str> = None;
    for ancestor in exe_path.ancestors() {
        let Some(name) = ancestor.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name == "target"
            && matches!(
                prev,
                Some(
                    "debug"
                        | "release"
                        | "aarch64-apple-darwin"
                        | "x86_64-apple-darwin"
                        | "x86_64-unknown-linux-gnu"
                        | "aarch64-unknown-linux-gnu"
                        | "x86_64-pc-windows-msvc"
                        | "aarch64-pc-windows-msvc"
                        | "x86_64-pc-windows-gnu"
                )
            )
            && ancestor
                .parent()
                .is_some_and(|workspace| workspace.join("Cargo.toml").is_file())
        {
            return true;
        }
        prev = Some(name);
    }
    false
}

pub fn env_auto_update_override() -> Option<AutoUpdateEnvOverride> {
    let raw = std::env::var(AUTO_UPDATE_ENV).ok()?;
    parse_auto_update_env_value(&raw)
}

fn parse_auto_update_env_value(raw: &str) -> Option<AutoUpdateEnvOverride> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "0" | "false" | "off" | "no" => Some(AutoUpdateEnvOverride::Disabled),
        "force" => Some(AutoUpdateEnvOverride::Force),
        "1" | "true" | "on" | "yes" => Some(AutoUpdateEnvOverride::Enabled),
        _ => None,
    }
}

fn running_inside_sandbox_env() -> bool {
    let sandbox_mode = std::env::var("MORPHZ_SANDBOX_MODE")
        .ok()
        .is_some_and(|v| !v.trim().is_empty() && v.trim() != "0" && v.trim() != "false");
    let sandbox_node = std::env::var("MORPHZ_SANDBOX_NODE_NAME")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());
    sandbox_mode || sandbox_node
}

pub fn check_auto_update_eligibility(exe_path: &Path, enabled: bool) -> AutoUpdateEligibility {
    let env_override = env_auto_update_override();
    if !enabled || env_override == Some(AutoUpdateEnvOverride::Disabled) {
        return AutoUpdateEligibility::DisabledByUser;
    }
    if current_edge_release_target().is_none() {
        return AutoUpdateEligibility::UnsupportedPlatform;
    }
    if running_inside_sandbox_env() {
        return AutoUpdateEligibility::DisabledInSandbox;
    }
    if !is_standalone_edge_executable(exe_path) {
        return AutoUpdateEligibility::NotStandaloneEdgeBinary;
    }
    if env_override != Some(AutoUpdateEnvOverride::Force) && is_cargo_dev_build_path(exe_path) {
        return AutoUpdateEligibility::DevBuildDirectory;
    }
    let Some(dir) = exe_path.parent() else {
        return AutoUpdateEligibility::NotWritable(
            "executable has no parent directory".to_string(),
        );
    };
    let probe_path = dir.join(format!(".morphz-edge-write-probe.{}", std::process::id()));
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
    {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe_path);
            AutoUpdateEligibility::Eligible
        }
        Err(error) => AutoUpdateEligibility::NotWritable(format!(
            "directory '{}' is not writable: {error}",
            dir.display()
        )),
    }
}

pub fn release_base_url_from_server_url(server_url: &str) -> Result<String, EdgeUpdateError> {
    let trimmed = server_url.trim().trim_end_matches('/');
    let url = Url::parse(trimmed)
        .map_err(|error| format!("invalid Edge server URL '{server_url}': {error}"))?;
    let host = url.host_str().unwrap_or_default();
    let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]");
    match url.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        other => {
            return Err(format!(
                "refusing Edge auto-update over insecure scheme '{other}' for non-loopback host '{host}'"
            )
            .into())
        }
    }
    let port_suffix = url
        .port()
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    let formatted_host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    Ok(format!(
        "{}://{formatted_host}{port_suffix}/edge",
        url.scheme()
    ))
}

pub fn build_edge_update_http_client() -> Result<reqwest::Client, EdgeUpdateError> {
    Ok(reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()?)
}

pub fn read_release_public_key(state_dir: &Path) -> Result<Vec<u8>, EdgeUpdateError> {
    let path = state_dir.join(RELEASE_PUBLIC_KEY_FILE);
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
    }
    let file = options
        .open(&path)
        .map_err(|error| format!("No trusted Edge release public key is installed: {error}"))?;
    if !file.metadata()?.is_file() {
        return Err("Trusted Edge release public key must be a regular file".into());
    }
    let mut pem = String::new();
    file.take(MAX_RELEASE_PUBLIC_KEY_BYTES + 1)
        .read_to_string(&mut pem)?;
    if pem.len() as u64 > MAX_RELEASE_PUBLIC_KEY_BYTES {
        return Err("Trusted Edge release public key exceeds its size budget".into());
    }
    let lines: Vec<_> = pem.trim().lines().map(str::trim).collect();
    let ["-----BEGIN PUBLIC KEY-----", body @ .., "-----END PUBLIC KEY-----"] = lines.as_slice()
    else {
        return Err("Invalid Edge release public key PEM".into());
    };
    let spki = base64::engine::general_purpose::STANDARD.decode(body.concat())?;
    let point = spki
        .strip_prefix(P256_SPKI_PREFIX)
        .filter(|p| p.len() == 65 && p[0] == 0x04)
        .ok_or("Trusted Edge release key must be an uncompressed P-256 public key")?;
    Ok(point.to_vec())
}

// SubjectPublicKeyInfo for id-ecPublicKey + prime256v1, followed by the
// uncompressed SEC1 point used by the already linked ring verifier.
const P256_SPKI_PREFIX: &[u8] = &[
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
    0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

#[derive(Deserialize)]
struct EdgeReleaseManifest {
    schema_version: u32,
    channel: String,
    version: String,
    artifacts: Vec<EdgeReleaseArtifact>,
}

#[derive(Deserialize)]
struct EdgeReleaseArtifact {
    platform: String,
    architecture: String,
    entrypoint: String,
    binary_sha256: Option<String>,
    binary_size_bytes: Option<u64>,
}

pub(crate) struct VerifiedEdgeRelease {
    sha256: String,
    size: u64,
}

impl VerifiedEdgeRelease {
    pub(crate) fn sha256(&self) -> &str {
        &self.sha256
    }
}

async fn fetch_update_metadata(
    http: &reqwest::Client,
    url: &str,
    limit: usize,
) -> Result<Vec<u8>, EdgeUpdateError> {
    let response = http.get(url).send().await?;
    if !response.status().is_success() {
        return Err(format!("Edge release metadata returned HTTP {}", response.status()).into());
    }
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err("Edge release metadata exceeds its size budget".into());
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        if chunk.len() > limit - bytes.len() {
            return Err("Edge release metadata exceeds its size budget".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) async fn fetch_verified_edge_release(
    http: &reqwest::Client,
    release_base_url: &str,
    target: &str,
    key: &[u8],
    current_sha256: &str,
) -> Result<VerifiedEdgeRelease, EdgeUpdateError> {
    let url = format!(
        "{}/releases/manifest.json",
        release_base_url.trim_end_matches('/')
    );
    let signature_url = format!("{url}.sig");
    let (manifest, sig) = tokio::try_join!(
        fetch_update_metadata(http, &url, MAX_RELEASE_MANIFEST_BYTES),
        fetch_update_metadata(http, &signature_url, MAX_RELEASE_SIGNATURE_BYTES),
    )?;
    signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_ASN1, key)
        .verify(&manifest, &sig)
        .map_err(|_| "Edge release manifest signature is not trusted")?;
    let manifest: EdgeReleaseManifest = serde_json::from_slice(&manifest)?;
    let version = semver::Version::parse(&manifest.version)?;
    let installed = semver::Version::parse(env!("CARGO_PKG_VERSION"))?;
    if manifest.schema_version != 1 || manifest.channel != "stable" || !version.pre.is_empty() {
        return Err("Edge auto-update requires a signed stable release manifest".into());
    }
    let (platform, architecture, expected_entrypoint) = match target {
        "darwin-arm64" => ("macos", "aarch64", "morphz-edge"),
        "darwin-amd64" => ("macos", "x86_64", "morphz-edge"),
        "linux-arm64" => ("linux", "aarch64", "morphz-edge"),
        "linux-amd64" => ("linux", "x86_64", "morphz-edge"),
        "windows-amd64" => ("windows", "x86_64", "morphz-edge.exe"),
        "windows-arm64" => ("windows", "aarch64", "morphz-edge.exe"),
        _ => return Err("Unsupported Edge release target".into()),
    };
    let mut eligible = manifest
        .artifacts
        .into_iter()
        .filter(|item| item.platform == platform && item.architecture == architecture);
    let item = eligible
        .next()
        .ok_or("No signed Edge artifact for this target")?;
    if eligible.next().is_some() || item.entrypoint != expected_entrypoint {
        return Err("Edge release artifact selection is ambiguous or invalid".into());
    }
    let sha256 = item
        .binary_sha256
        .as_deref()
        .and_then(normalize_sha256_hex)
        .ok_or("Signed Edge release has no raw binary SHA-256")?;
    let size = item
        .binary_size_bytes
        .filter(|size| (20..=MAX_EDGE_BINARY_BYTES).contains(size))
        .ok_or("Signed Edge release has no valid raw binary size")?;
    if sha256 != current_sha256 && version.cmp_precedence(&installed).is_le() {
        return Err("Refusing a different Edge binary without a newer signed version".into());
    }
    Ok(VerifiedEdgeRelease { sha256, size })
}

pub fn validate_binary_header_for_target(
    header: &[u8],
    target: &str,
) -> Result<(), EdgeUpdateError> {
    if header.len() < 20 {
        return Err("downloaded Edge binary is truncated".into());
    }
    match target {
        "linux-amd64" | "linux-arm64" => {
            if !(header[0] == 0x7f
                && header[1] == b'E'
                && header[2] == b'L'
                && header[3] == b'F'
                && header[4] == 0x02)
            {
                return Err(format!("downloaded binary for '{target}' is not ELF64").into());
            }
            let machine = u16::from_le_bytes([header[18], header[19]]);
            let expected = if target == "linux-amd64" { 0x3e } else { 0xb7 };
            if machine != expected {
                return Err(format!(
                    "downloaded ELF64 machine type {machine:#x} does not match target '{target}'"
                )
                .into());
            }
        }
        "darwin-arm64" | "darwin-amd64" => {
            // Mach-O 64-bit little-endian MH_MAGIC_64 (0xfeedfacf -> cf fa ed fe)
            if !(header[0] == 0xcf && header[1] == 0xfa && header[2] == 0xed && header[3] == 0xfe) {
                return Err(
                    format!("downloaded binary for '{target}' is not Mach-O 64-bit").into(),
                );
            }
            let cputype = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
            let expected = if target == "darwin-arm64" {
                0x0100_000c
            } else {
                0x0100_0007
            };
            if cputype != expected {
                return Err(format!(
                    "downloaded Mach-O cputype {cputype:#x} does not match target '{target}'"
                )
                .into());
            }
        }
        "windows-amd64" | "windows-arm64" => {
            if !(header[0] == b'M' && header[1] == b'Z') {
                return Err(format!("downloaded binary for '{target}' is not a Windows PE").into());
            }
            if header.len() < 64 {
                return Err(
                    format!("downloaded binary for '{target}' has truncated PE header").into(),
                );
            }
            let pe_offset =
                u32::from_le_bytes([header[0x3c], header[0x3d], header[0x3e], header[0x3f]])
                    as usize;
            let pe_end = pe_offset
                .checked_add(6)
                .ok_or_else(|| format!("downloaded binary for '{target}' has invalid PE offset"))?;
            if pe_end > header.len() {
                return Err(
                    format!("downloaded binary for '{target}' has out-of-range PE offset").into(),
                );
            }
            if &header[pe_offset..pe_offset + 4] != b"PE\0\0" {
                return Err(format!("downloaded binary for '{target}' is not a Windows PE").into());
            }
            let machine = u16::from_le_bytes([header[pe_offset + 4], header[pe_offset + 5]]);
            let expected = if target == "windows-amd64" {
                0x8664
            } else {
                0xaa64
            };
            if machine != expected {
                return Err(format!(
                    "downloaded PE machine type {machine:#x} does not match target '{target}'"
                )
                .into());
            }
        }
        other => {
            return Err(format!("unsupported release target '{other}'").into());
        }
    }
    Ok(())
}

async fn verify_staged_executable(staged_path: &Path) -> Result<(), EdgeUpdateError> {
    let mut command = tokio::process::Command::new(staged_path);
    command
        .kill_on_drop(true)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let status = tokio::time::timeout(SELF_CHECK_TIMEOUT, command.status())
        .await
        .map_err(|_| "staged morphz-edge --version timed out")??;
    if !status.success() {
        return Err(format!("staged morphz-edge --version exited with status {status}").into());
    }
    Ok(())
}

pub(crate) async fn download_and_stage_edge_binary(
    http: &reqwest::Client,
    release_base_url: &str,
    target: &str,
    target_exe: &Path,
    release: &VerifiedEdgeRelease,
    verify_self_exec: bool,
) -> Result<StagedEdgeBinary, EdgeUpdateError> {
    let expected = release.sha256();
    let exe_dir = target_exe
        .parent()
        .ok_or("target executable has no parent directory")?;
    fs::create_dir_all(exe_dir)?;
    let entrypoint = if target.starts_with("windows-") {
        "morphz-edge.exe"
    } else {
        "morphz-edge"
    };
    let url = format!(
        "{}/releases/{}/{entrypoint}",
        release_base_url.trim_end_matches('/'),
        target
    );
    let response = http.get(&url).send().await?;
    if !response.status().is_success() {
        return Err(format!(
            "release binary endpoint returned HTTP {} for '{}'",
            response.status(),
            url
        )
        .into());
    }
    if let Some(len) = response.content_length().filter(|len| *len != release.size) {
        return Err(
            format!("release binary size ({len} bytes) differs from the signed manifest").into(),
        );
    }

    let (file, temp_path) = tempfile::Builder::new()
        .prefix(".morphz-edge.update.")
        .tempfile_in(exe_dir)?
        .into_parts();
    let mut file = tokio::fs::File::from_std(file);
    let mut stream = response.bytes_stream();
    let mut hasher = Sha256::new();
    let mut total_bytes: u64 = 0;
    let mut header_prefix = Vec::with_capacity(1024);

    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        total_bytes = total_bytes.saturating_add(chunk.len() as u64);
        if total_bytes > release.size {
            return Err("downloaded Edge binary exceeded its signed size".into());
        }
        if header_prefix.len() < 1024 {
            let need = 1024 - header_prefix.len();
            let take = need.min(chunk.len());
            header_prefix.extend_from_slice(&chunk[..take]);
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    file.sync_data().await?;
    drop(file);

    let actual = format!("{:x}", hasher.finalize());
    if actual != expected || total_bytes != release.size {
        return Err(format!(
            "downloaded Edge binary SHA-256 mismatch: expected={expected}, actual={actual}"
        )
        .into());
    }
    validate_binary_header_for_target(&header_prefix, target)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&*temp_path, fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("xattr")
            .args(["-d", "com.apple.quarantine"])
            .arg(temp_path.as_os_str())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    if verify_self_exec {
        verify_staged_executable(&temp_path).await?;
    }

    Ok(StagedEdgeBinary {
        temp_path: temp_path.keep()?,
        target_exe: target_exe.to_path_buf(),
        sha256: actual,
        cleanup_on_drop: true,
    })
}

pub fn recent_auto_update_blocked(state_dir: &Path, target_sha256: &str, now_unix: i64) -> bool {
    let sentinel_path = state_dir.join(UPDATE_LAST_FILE);
    let Ok(bytes) = fs::read(sentinel_path) else {
        return false;
    };
    let Ok(sentinel) = serde_json::from_slice::<AutoUpdateSentinel>(&bytes) else {
        return false;
    };
    sentinel.target_sha256.eq_ignore_ascii_case(target_sha256)
        && now_unix.saturating_sub(sentinel.installed_at_unix) < CRASH_LOOP_WINDOW_SECS
}

pub fn install_staged_edge_binary(
    staged: &mut StagedEdgeBinary,
    state_dir: &Path,
    current_sha256: &str,
) -> Result<(), EdgeUpdateError> {
    fs::create_dir_all(state_dir)?;
    let lock_path = state_dir.join(UPDATE_LOCK_FILE);
    let mut lock_options = OpenOptions::new();
    lock_options
        .read(true)
        .write(true)
        .create(true)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        lock_options.mode(0o600);
    }
    let lock_file = lock_options.open(&lock_path)?;
    let mut lock = fd_lock::RwLock::new(lock_file);
    let _guard = lock
        .try_write()
        .map_err(|error| format!("another morphz-edge update is in progress: {error}"))?;
    if compute_file_sha256(&staged.target_exe)? != current_sha256 {
        return Err("Installed Edge binary changed while the update was pending".into());
    }

    #[cfg(windows)]
    {
        let backup = staged
            .target_exe
            .parent()
            .ok_or("target executable has no parent directory")?
            .join(PREV_BACKUP_NAME);
        if backup.exists() {
            let _ = fs::remove_file(&backup);
        }
        fs::rename(&staged.target_exe, &backup)?;
        if let Err(err) = fs::rename(&staged.temp_path, &staged.target_exe) {
            let _ = fs::rename(&backup, &staged.target_exe);
            return Err(err.into());
        }
        staged.keep_or_disarm();
    }
    #[cfg(not(windows))]
    {
        if let Some(dir) = staged.target_exe.parent() {
            let backup = dir.join(PREV_BACKUP_NAME);
            let temporary = tempfile::Builder::new()
                .prefix(".morphz-edge.backup.")
                .tempfile_in(dir)?;
            fs::copy(&staged.target_exe, temporary.path())?;
            temporary.persist(backup)?;
        }

        fs::rename(&staged.temp_path, &staged.target_exe)?;
        staged.keep_or_disarm();
    }

    let sentinel = AutoUpdateSentinel {
        target_sha256: staged.sha256.clone(),
        previous_sha256: current_sha256.to_string(),
        installed_at_unix: chrono::Utc::now().timestamp(),
    };
    let sentinel_path = state_dir.join(UPDATE_LAST_FILE);
    let payload = serde_json::to_vec_pretty(&sentinel)?;
    let _ = fs::write(sentinel_path, payload);
    Ok(())
}

pub fn exec_replace_current_process(exe_path: &Path) -> Result<(), EdgeUpdateError> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        let err = std::process::Command::new(exe_path).args(args).exec();
        Err(format!(
            "failed to exec updated morphz-edge at '{}': {err}",
            exe_path.display()
        )
        .into())
    }
    #[cfg(not(unix))]
    {
        let _ = exe_path;
        Ok(())
    }
}

pub fn auto_update_backoff_duration(consecutive_failures: u32) -> Duration {
    match consecutive_failures {
        0 | 1 => Duration::from_secs(5 * 60),
        2 => Duration::from_secs(15 * 60),
        _ => Duration::from_secs(60 * 60),
    }
}

pub async fn check_or_apply_manual_edge_update(
    exe_path: &Path,
    server_url: &str,
    state_dir: &Path,
    check_only: bool,
    verify_self_exec: bool,
) -> Result<EdgeUpdateCheckReport, EdgeUpdateError> {
    let target = current_edge_release_target()
        .ok_or("this OS/architecture does not have published morphz-edge releases")?;
    let base_url = release_base_url_from_server_url(server_url)?;
    let current_sha = compute_file_sha256(exe_path)?;
    let http = build_edge_update_http_client()?;
    let trust_key = read_release_public_key(state_dir)?;
    let release =
        fetch_verified_edge_release(&http, &base_url, target, &trust_key, &current_sha).await?;
    let remote_sha = release.sha256().to_owned();

    if current_sha == remote_sha {
        return Ok(EdgeUpdateCheckReport {
            status: "up_to_date".to_string(),
            target: target.to_string(),
            executable: exe_path.to_string_lossy().into_owned(),
            current_sha256: current_sha,
            remote_sha256: remote_sha,
            updated: false,
        });
    }

    if check_only {
        return Ok(EdgeUpdateCheckReport {
            status: "update_available".to_string(),
            target: target.to_string(),
            executable: exe_path.to_string_lossy().into_owned(),
            current_sha256: current_sha,
            remote_sha256: remote_sha,
            updated: false,
        });
    }

    if !is_standalone_edge_executable(exe_path) {
        return Err(format!(
            "refusing to overwrite '{}' in-place because it is not the standalone 'morphz-edge' binary",
            exe_path.display()
        )
        .into());
    }

    let mut staged = download_and_stage_edge_binary(
        &http,
        &base_url,
        target,
        exe_path,
        &release,
        verify_self_exec,
    )
    .await?;
    install_staged_edge_binary(&mut staged, state_dir, &current_sha)?;

    Ok(EdgeUpdateCheckReport {
        status: "updated".to_string(),
        target: target.to_string(),
        executable: exe_path.to_string_lossy().into_owned(),
        current_sha256: current_sha,
        remote_sha256: remote_sha,
        updated: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};

    fn fake_header_for_current_target() -> Vec<u8> {
        let mut bytes = vec![0_u8; 64];
        match current_edge_release_target() {
            Some("darwin-arm64") => {
                bytes[0..4].copy_from_slice(&[0xcf, 0xfa, 0xed, 0xfe]);
                bytes[4..8].copy_from_slice(&0x0100_000c_u32.to_le_bytes());
            }
            Some("darwin-amd64") => {
                bytes[0..4].copy_from_slice(&[0xcf, 0xfa, 0xed, 0xfe]);
                bytes[4..8].copy_from_slice(&0x0100_0007_u32.to_le_bytes());
            }
            Some("linux-amd64") => {
                bytes[0..5].copy_from_slice(&[0x7f, b'E', b'L', b'F', 0x02]);
                bytes[18..20].copy_from_slice(&0x3e_u16.to_le_bytes());
            }
            Some("linux-arm64") => {
                bytes[0..5].copy_from_slice(&[0x7f, b'E', b'L', b'F', 0x02]);
                bytes[18..20].copy_from_slice(&0xb7_u16.to_le_bytes());
            }
            Some("windows-amd64") => {
                bytes.resize(0x88, 0);
                bytes[0..2].copy_from_slice(b"MZ");
                bytes[0x3c..0x40].copy_from_slice(&0x80_u32.to_le_bytes());
                bytes[0x80..0x84].copy_from_slice(b"PE\0\0");
                bytes[0x84..0x86].copy_from_slice(&0x8664_u16.to_le_bytes());
            }
            Some("windows-arm64") => {
                bytes.resize(0x88, 0);
                bytes[0..2].copy_from_slice(b"MZ");
                bytes[0x3c..0x40].copy_from_slice(&0x80_u32.to_le_bytes());
                bytes[0x80..0x84].copy_from_slice(b"PE\0\0");
                bytes[0x84..0x86].copy_from_slice(&0xaa64_u16.to_le_bytes());
            }
            _ => {}
        }
        bytes
    }

    #[test]
    fn windows_pe_header_validation_checks_magic_offset_and_machine() {
        let mut pe_amd64 = vec![0_u8; 0x88];
        pe_amd64[0..2].copy_from_slice(b"MZ");
        pe_amd64[0x3c..0x40].copy_from_slice(&0x80_u32.to_le_bytes());
        pe_amd64[0x80..0x84].copy_from_slice(b"PE\0\0");
        pe_amd64[0x84..0x86].copy_from_slice(&0x8664_u16.to_le_bytes());
        assert!(validate_binary_header_for_target(&pe_amd64, "windows-amd64").is_ok());
        assert!(validate_binary_header_for_target(&pe_amd64, "windows-arm64").is_err());

        let mut pe_arm64 = pe_amd64.clone();
        pe_arm64[0x84..0x86].copy_from_slice(&0xaa64_u16.to_le_bytes());
        assert!(validate_binary_header_for_target(&pe_arm64, "windows-arm64").is_ok());
        assert!(validate_binary_header_for_target(&pe_arm64, "windows-amd64").is_err());

        let mut bad_offset = pe_amd64.clone();
        bad_offset[0x3c..0x40].copy_from_slice(&0xffff_u32.to_le_bytes());
        assert!(validate_binary_header_for_target(&bad_offset, "windows-amd64").is_err());

        let mut not_pe = vec![0_u8; 0x88];
        not_pe[0..4].copy_from_slice(&[0x7f, b'E', b'L', b'F']);
        assert!(validate_binary_header_for_target(&not_pe, "windows-amd64").is_err());
    }

    #[test]
    fn release_url_validation_allows_https_and_loopback_http_only() {
        assert_eq!(
            release_base_url_from_server_url("https://morphz.cloud/edge").unwrap(),
            "https://morphz.cloud/edge"
        );
        assert_eq!(
            release_base_url_from_server_url("http://127.0.0.1:8787/edge/").unwrap(),
            "http://127.0.0.1:8787/edge"
        );
        assert!(release_base_url_from_server_url("http://morphz.cloud/edge").is_err());
    }

    #[test]
    fn dev_build_path_and_binary_name_guards_protect_cargo_and_morphz() {
        let temp = tempfile::tempdir().unwrap();
        let non_edge = temp.path().join("morphz");
        assert_eq!(
            check_auto_update_eligibility(&non_edge, true),
            AutoUpdateEligibility::NotStandaloneEdgeBinary
        );
        assert_eq!(
            check_auto_update_eligibility(&temp.path().join("morphz-edge"), false),
            AutoUpdateEligibility::DisabledByUser
        );

        let fake_repo = temp.path().join("repo");
        let fake_release = fake_repo.join("target").join("release");
        fs::create_dir_all(&fake_release).unwrap();
        fs::write(
            fake_repo.join("Cargo.toml"),
            "[package]\nname = \"morphz\"\n",
        )
        .unwrap();
        let dev_bin = fake_release.join("morphz-edge");
        fs::write(&dev_bin, b"dev").unwrap();
        assert!(is_cargo_dev_build_path(&dev_bin));
        assert_eq!(
            check_auto_update_eligibility(&dev_bin, true),
            AutoUpdateEligibility::DevBuildDirectory
        );
    }

    #[tokio::test]
    async fn download_verify_and_install_replaces_atomically_and_rejects_bad_sha() {
        let Some(target) = current_edge_release_target() else {
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        let bin_dir = temp.path().join("bin");
        let state_dir = temp.path().join("state");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&state_dir).unwrap();

        let installed = bin_dir.join("morphz-edge");
        fs::write(&installed, b"old-binary-v1").unwrap();
        let old_sha = compute_file_sha256(&installed).unwrap();

        let mut payload = fake_header_for_current_target();
        payload.extend_from_slice(b"new-edge-binary-payload-v2");
        let payload_sha = format!("{:x}", Sha256::digest(&payload));

        use ring::rand::SystemRandom;
        use ring::signature::KeyPair as _;
        let rng = SystemRandom::new();
        let algorithm = &signature::ECDSA_P256_SHA256_ASN1_SIGNING;
        let pkcs8 = signature::EcdsaKeyPair::generate_pkcs8(algorithm, &rng).unwrap();
        let signer = signature::EcdsaKeyPair::from_pkcs8(algorithm, pkcs8.as_ref(), &rng).unwrap();
        let public_der = [P256_SPKI_PREFIX, signer.public_key().as_ref()].concat();
        let public_pem = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(public_der)
        );
        assert!(read_release_public_key(&state_dir).is_err());
        fs::write(state_dir.join(RELEASE_PUBLIC_KEY_FILE), public_pem).unwrap();
        let platform = if target.starts_with("darwin-") {
            "macos"
        } else if target.starts_with("windows-") {
            "windows"
        } else {
            "linux"
        };
        let entrypoint = if platform == "windows" {
            "morphz-edge.exe"
        } else {
            "morphz-edge"
        };
        let architecture = if target.ends_with("arm64") {
            "aarch64"
        } else {
            "x86_64"
        };
        let manifest = serde_json::to_vec(&serde_json::json!({
            "schema_version": 1, "channel": "stable", "version": "99.0.0",
            "artifacts": [{
                "platform": platform, "architecture": architecture, "entrypoint": entrypoint,
                "binary_sha256": payload_sha, "binary_size_bytes": payload.len()
            }]
        }))
        .unwrap();
        let signed = signer.sign(&rng, &manifest).unwrap().as_ref().to_vec();
        let mut wrong_key = signer.public_key().as_ref().to_vec();
        wrong_key[64] ^= 1;
        let bin_path = format!("/edge/releases/{target}/{entrypoint}");
        let bin_bytes = payload.clone();

        let app = Router::new()
            .route(
                "/edge/releases/manifest.json",
                get(move || async move { manifest }),
            )
            .route(
                "/edge/releases/manifest.json.sig",
                get(move || async move { signed }),
            )
            .route(&bin_path, get(move || async move { bin_bytes.clone() }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let http = build_edge_update_http_client().unwrap();
        let base_url = format!("http://{addr}/edge");

        assert!(
            fetch_verified_edge_release(&http, &base_url, target, &wrong_key, &old_sha)
                .await
                .is_err()
        );
        assert_eq!(fs::read(&installed).unwrap(), b"old-binary-v1");

        // Mismatched SHA must reject and leave installed binary untouched.
        let bad_release = VerifiedEdgeRelease {
            sha256: "f".repeat(64),
            size: payload.len() as u64,
        };
        assert!(download_and_stage_edge_binary(
            &http,
            &base_url,
            target,
            &installed,
            &bad_release,
            false,
        )
        .await
        .is_err());
        assert_eq!(fs::read(&installed).unwrap(), b"old-binary-v1");

        // Matching SHA stages, installs atomically, preserves .prev backup, and records sentinel.
        let report = check_or_apply_manual_edge_update(
            &installed,
            &format!("http://{addr}/edge"),
            &state_dir,
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(report.status, "updated");
        assert!(report.updated);
        assert_eq!(report.current_sha256, old_sha);
        assert_eq!(report.remote_sha256, payload_sha);
        assert_eq!(fs::read(&installed).unwrap(), payload);
        assert_eq!(
            fs::read(bin_dir.join(PREV_BACKUP_NAME)).unwrap(),
            b"old-binary-v1"
        );
        assert!(recent_auto_update_blocked(
            &state_dir,
            &payload_sha,
            chrono::Utc::now().timestamp()
        ));

        server.abort();
    }
}
