//! The local Runtime and a separate Edge can address the very same Aqua
//! session. A mutex in one process cannot arbitrate between those clients.
use super::Result;
use std::fs::File;

pub(super) struct Claim {
    _file: File,
    #[cfg(unix)]
    path: std::path::PathBuf,
}
impl Drop for Claim {
    fn drop(&mut self) {
        // Still holding the kernel lock. Contenders verify the inode after
        // acquiring it, so a descriptor opened before unlink cannot win.
        // On Windows, FILE_FLAG_DELETE_ON_CLOSE removes the lock file
        // atomically when the handle closes (including on process crash).
        #[cfg(unix)]
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(unix)]
fn claim(dir: &std::path::Path, name: &str) -> Result<Claim> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let path = dir.join(name);
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .custom_flags(nix::libc::O_NOFOLLOW)
        .mode(0o600)
        .open(&path)?;
    file.try_lock()
        .map_err(|_| "another execution node owns this window or foreground input")?;
    let current = std::fs::symlink_metadata(&path)?;
    let held = file.metadata()?;
    if !current.is_file() || held.dev() != current.dev() || held.ino() != current.ino() {
        return Err("window ownership changed".into());
    }
    Ok(Claim { _file: file, path })
}

#[cfg(windows)]
fn claim(dir: &std::path::Path, name: &str) -> Result<Claim> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION};
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;
    let path = dir.join(name);
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(&path)
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::PermissionDenied
                || matches!(
                    err.raw_os_error().map(|c| c as u32),
                    Some(ERROR_SHARING_VIOLATION | ERROR_ACCESS_DENIED)
                )
            {
                "another execution node owns this window or foreground input".to_string()
            } else {
                err.to_string()
            }
        })?;
    Ok(Claim { _file: file })
}

#[cfg(all(unix, not(test)))]
fn claim_dir() -> Result<std::path::PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").ok_or("computer session has no home")?;
        Ok(std::path::PathBuf::from(home).join("Library/Caches/ai.morphz.computer-use/claims"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CACHE_HOME").filter(|v| !v.is_empty()) {
            return Ok(std::path::PathBuf::from(xdg).join("morphz/computer-use/claims"));
        }
        let home = std::env::var_os("HOME").ok_or("computer session has no home")?;
        Ok(std::path::PathBuf::from(home).join(".cache/morphz/computer-use/claims"))
    }
}

#[cfg(all(windows, not(test)))]
fn claim_dir() -> Result<std::path::PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .filter(|v| !v.is_empty())
                .map(|home| std::path::PathBuf::from(home).join("AppData").join("Local"))
        })
        .ok_or("computer session has no LOCALAPPDATA")?;
    Ok(base.join("Morphz").join("ComputerUse").join("claims"))
}

pub(super) fn acquire(name: &str) -> Result<Option<Claim>> {
    #[cfg(all(any(unix, windows), not(test)))]
    {
        if name != "foreground" && !super::window_key(name) {
            return Err("invalid window lock".into());
        }
        let dir = claim_dir()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&dir)?;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            std::fs::create_dir_all(&dir)?;
            let meta = std::fs::symlink_metadata(&dir)?;
            if !meta.is_dir() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0) {
                return Err("computer claim directory must not be a reparse point".into());
            }
        }
        claim(&dir, name).map(Some)
    }
    #[cfg(any(not(any(unix, windows)), test))]
    {
        let _ = name;
        Ok(None)
    }
}

#[cfg(all(test, any(unix, windows)))]
#[test]
fn separate_process_descriptors_share_one_lock_per_resource() {
    let temp = tempfile::tempdir().unwrap();
    let one = claim(temp.path(), "window-1").unwrap();
    assert!(claim(temp.path(), "window-1").is_err());
    let _two = claim(temp.path(), "window-2").unwrap();
    drop(one);
    #[cfg(unix)]
    assert!(!temp.path().join("window-1").exists());
    #[cfg(windows)]
    assert!(!temp.path().join("window-1").exists());
    assert!(claim(temp.path(), "window-1").is_ok());
}
