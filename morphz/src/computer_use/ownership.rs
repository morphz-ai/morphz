//! The local Runtime and a separate Edge can address the very same Aqua
//! session. A mutex in one process cannot arbitrate between those clients.
use super::Result;
use std::fs::File;

pub(super) struct Claim {
    _file: File,
    path: std::path::PathBuf,
}
impl Drop for Claim {
    fn drop(&mut self) {
        // Still holding the kernel lock. Contenders verify the inode after
        // acquiring it, so a descriptor opened before unlink cannot win.
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(any(target_os = "macos", all(test, unix)))]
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

#[cfg(unix)]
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

pub(super) fn acquire(name: &str) -> Result<Option<Claim>> {
    #[cfg(all(unix, not(test)))]
    {
        use std::os::unix::fs::DirBuilderExt;
        if name != "foreground" && !super::window_key(name) {
            return Err("invalid window lock".into());
        }
        let dir = claim_dir()?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        claim(&dir, name).map(Some)
    }
    #[cfg(any(not(unix), test))]
    {
        let _ = name;
        Ok(None)
    }
}

#[cfg(all(test, unix))]
#[test]
fn separate_process_descriptors_share_one_lock_per_resource() {
    let temp = tempfile::tempdir().unwrap();
    let one = claim(temp.path(), "window-1").unwrap();
    assert!(claim(temp.path(), "window-1").is_err());
    let _two = claim(temp.path(), "window-2").unwrap();
    drop(one);
    assert!(claim(temp.path(), "window-1").is_ok());
}
