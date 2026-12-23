//! Platform-specific storage, permissions, Native Messaging manifest
//! registration, stdio framing mode, and local IPC for the browser host.
use super::{json, Result, Value};
use serde_json::from_slice;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

pub(super) fn lock_path(base: &Path, profile: &str) -> PathBuf {
    let uid = format!("{:x}", Sha256::digest(profile.as_bytes()));
    base.join(format!("{}.lock", &uid[..16]))
}

pub(super) fn open_host_lock(path: &Path) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    file.try_lock()?;
    Ok(file)
}

pub(super) fn is_host_locked(path: &Path) -> bool {
    fs::File::open(path)
        .is_ok_and(|f| matches!(f.try_lock_shared(), Err(fs::TryLockError::WouldBlock)))
}

pub(super) fn manifest_bytes(exe: &Path, host_name: &str, origins: &[&str]) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec_pretty(&json!({
        "name": host_name,
        "description": "Morphz browser connection",
        "path": exe,
        "type": "stdio",
        "allowed_origins": origins,
    }))?)
}

pub(super) fn write_manifest_checked(
    dest: &Path,
    bytes: &[u8],
    host_name: &str,
    origins: &[&str],
    suffix: &str,
) -> Result<()> {
    if dest.exists() {
        let old: Value = from_slice(&fs::read(dest)?)?;
        let owned_origins = old["allowed_origins"].as_array().is_some_and(|list| {
            !list.is_empty()
                && list
                    .iter()
                    .all(|item| item.as_str().is_some_and(|s| origins.contains(&s)))
        });
        if old["name"] != host_name || !owned_origins {
            return Err("another host already owns this manifest".into());
        }
    }
    write_atomic(dest, bytes, suffix)
}

#[cfg(unix)]
pub(super) use self::unix::{
    connect_local, default_root, endpoint_is_ready, file_identity_matches, install_manifests,
    prepare_stdio_binary, private_dir, write_atomic, LocalListener,
};

#[cfg(windows)]
pub(super) use self::windows::{
    connect_local, default_root, endpoint_is_ready, file_identity_matches, install_manifests,
    prepare_stdio_binary, private_dir, write_atomic, LocalListener,
};

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{
        DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt,
    };
    use tokio::net::{UnixListener, UnixStream};

    const MAX_SUN_PATH_BYTES: usize = 100;

    fn home_dir() -> Result<PathBuf> {
        Ok(PathBuf::from(
            std::env::var_os("HOME").ok_or("missing home")?,
        ))
    }

    #[cfg(target_os = "macos")]
    fn app_support_dir() -> Result<PathBuf> {
        Ok(home_dir()?.join("Library/Application Support"))
    }

    #[cfg(target_os = "macos")]
    pub(in crate::browser_use::native) fn default_root() -> Result<PathBuf> {
        Ok(app_support_dir()?.join("Morphz/Browser"))
    }

    #[cfg(not(target_os = "macos"))]
    fn xdg_config_dir() -> Result<PathBuf> {
        if let Some(dir) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(dir));
        }
        Ok(home_dir()?.join(".config"))
    }

    #[cfg(not(target_os = "macos"))]
    pub(in crate::browser_use::native) fn default_root() -> Result<PathBuf> {
        let data_dir = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or(home_dir()?.join(".local/share"));
        Ok(data_dir.join("morphz/browser"))
    }

    pub(in crate::browser_use::native) fn private_dir(path: &Path) -> Result<()> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)?;
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_dir() || meta.mode() & 0o077 != 0 {
            return Err("browser home must be a private directory".into());
        }
        Ok(())
    }

    pub(in crate::browser_use::native) fn write_atomic(
        path: &Path,
        bytes: &[u8],
        suffix: &str,
    ) -> Result<()> {
        let tmp = path.with_extension(suffix);
        let mut f = fs::OpenOptions::new()
            .mode(0o600)
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        let written = (|| -> io::Result<()> {
            f.write_all(bytes)?;
            f.sync_all()
        })();
        drop(f);
        if let Err(err) = written {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        Ok(())
    }

    pub(in crate::browser_use::native) fn file_identity_matches(
        path: &Path,
        file: &fs::File,
    ) -> Result<bool> {
        Ok(fs::metadata(path)?.ino() == file.metadata()?.ino())
    }

    pub(in crate::browser_use::native) fn prepare_stdio_binary() {}

    pub(in crate::browser_use::native) fn install_manifests(
        _base: &Path,
        exe: &Path,
        host_name: &str,
        origins: &[&str],
        temp_suffix: &str,
    ) -> Result<()> {
        let bytes = manifest_bytes(exe, host_name, origins)?;
        #[cfg(target_os = "macos")]
        let (config_root, required, optional): (PathBuf, &[&str], &[&str]) = (
            app_support_dir()?,
            &["Google/Chrome", "Microsoft Edge"],
            &["Chromium", "BraveSoftware/Brave-Browser"],
        );
        #[cfg(not(target_os = "macos"))]
        let (config_root, required, optional): (PathBuf, &[&str], &[&str]) = (
            xdg_config_dir()?,
            &["google-chrome", "microsoft-edge", "chromium"],
            &[
                "BraveSoftware/Brave-Browser",
                "vivaldi",
                "google-chrome-beta",
                "google-chrome-unstable",
                "microsoft-edge-beta",
                "microsoft-edge-dev",
            ],
        );

        let filename = format!("{host_name}.json");
        for (idx, product) in required.iter().enumerate() {
            let folder = config_root.join(product).join("NativeMessagingHosts");
            fs::create_dir_all(&folder)?;
            let suffix = format!("{temp_suffix}.{idx}");
            write_manifest_checked(&folder.join(&filename), &bytes, host_name, origins, &suffix)?;
        }
        for (idx, product) in optional.iter().enumerate() {
            let parent = config_root.join(product);
            if !parent.is_dir() {
                continue;
            }
            let folder = parent.join("NativeMessagingHosts");
            fs::create_dir_all(&folder)?;
            let suffix = format!("{temp_suffix}.opt.{idx}");
            write_manifest_checked(&folder.join(&filename), &bytes, host_name, origins, &suffix)?;
        }
        Ok(())
    }

    fn socket_path(base: &Path, profile: &str) -> Result<PathBuf> {
        let uid = format!("{:x}", Sha256::digest(profile.as_bytes()));
        let path = base.join(format!("{}.sock", &uid[..16]));
        if path.as_os_str().as_bytes().len() >= MAX_SUN_PATH_BYTES {
            return Err(
                "browser socket path exceeds OS limit; set a shorter MORPHZ_BROWSER_HOME".into(),
            );
        }
        Ok(path)
    }

    pub(in crate::browser_use::native) fn endpoint_is_ready(base: &Path, profile: &str) -> bool {
        let Ok(path) = socket_path(base, profile) else {
            return false;
        };
        fs::symlink_metadata(&path).is_ok_and(|v| v.file_type().is_socket())
            && is_host_locked(&lock_path(base, profile))
    }

    pub(in crate::browser_use::native) struct LocalListener {
        listener: UnixListener,
        path: PathBuf,
        uid: u32,
    }

    impl Drop for LocalListener {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
        }
    }

    impl LocalListener {
        pub(in crate::browser_use::native) fn bind(base: &Path, profile: &str) -> Result<Self> {
            let path = socket_path(base, profile)?;
            if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_socket()) {
                fs::remove_file(&path)?;
            }
            let listener = UnixListener::bind(&path)?;
            if let Err(err) = fs::set_permissions(&path, fs::Permissions::from_mode(0o600)) {
                let _ = fs::remove_file(&path);
                return Err(err.into());
            }
            let uid = match fs::metadata(&path) {
                Ok(meta) => meta.uid(),
                Err(err) => {
                    let _ = fs::remove_file(&path);
                    return Err(err.into());
                }
            };
            Ok(Self {
                listener,
                path,
                uid,
            })
        }

        pub(in crate::browser_use::native) async fn accept(&mut self) -> Result<UnixStream> {
            loop {
                let (stream, _) = self.listener.accept().await?;
                if stream.peer_cred().is_ok_and(|cred| cred.uid() == self.uid) {
                    return Ok(stream);
                }
            }
        }
    }

    pub(in crate::browser_use::native) async fn connect_local(
        base: &Path,
        profile: &str,
    ) -> Result<UnixStream> {
        let path = socket_path(base, profile)?;
        let peer = UnixStream::connect(path)
            .await
            .map_err(|_| "paired browser offline; reconnect the selected profile")?;
        if peer.peer_cred()?.uid() != fs::metadata(base)?.uid() {
            return Err("unexpected browser host".into());
        }
        Ok(peer)
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::ptr::{null, null_mut};
    use std::time::Duration;
    use tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
    };
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, ERROR_PIPE_BUSY, ERROR_SUCCESS, HANDLE, HLOCAL,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, FILE_ATTRIBUTE_REPARSE_POINT, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const _O_BINARY: i32 = 0x8000;
    const PIPE_CONNECT_ATTEMPTS: usize = 40;
    const PIPE_CONNECT_RETRY_MS: u64 = 50;

    extern "C" {
        fn _setmode(fd: i32, mode: i32) -> i32;
    }

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    struct LocalAllocGuard(*mut core::ffi::c_void);
    unsafe impl Send for LocalAllocGuard {}
    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0 as HLOCAL);
                }
            }
        }
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn current_user_sid() -> Result<String> {
        unsafe {
            let mut token: HANDLE = 0;
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(io::Error::last_os_error().into());
            }
            let _token_guard = HandleGuard(token);
            let mut needed: u32 = 0;
            GetTokenInformation(token, TokenUser, null_mut(), 0, &mut needed);
            if needed == 0 {
                return Err(io::Error::last_os_error().into());
            }
            let mut buf = vec![0u8; needed as usize];
            if GetTokenInformation(
                token,
                TokenUser,
                buf.as_mut_ptr().cast(),
                needed,
                &mut needed,
            ) == 0
            {
                return Err(io::Error::last_os_error().into());
            }
            let user = &*(buf.as_ptr().cast::<TOKEN_USER>());
            let mut wide_sid: *mut u16 = null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut wide_sid) == 0 || wide_sid.is_null() {
                return Err(io::Error::last_os_error().into());
            }
            let _sid_guard = LocalAllocGuard(wide_sid.cast());
            let mut len = 0usize;
            while *wide_sid.add(len) != 0 {
                len += 1;
            }
            Ok(String::from_utf16_lossy(std::slice::from_raw_parts(
                wide_sid, len,
            )))
        }
    }

    fn security_descriptor_from_sddl(sddl: &str) -> Result<LocalAllocGuard> {
        let wide = to_wide_null(OsStr::new(sddl));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(io::Error::last_os_error().into());
        }
        Ok(LocalAllocGuard(sd))
    }

    pub(in crate::browser_use::native) fn default_root() -> Result<PathBuf> {
        let base = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .filter(|v| !v.is_empty())
                    .map(|home| PathBuf::from(home).join("AppData").join("Local"))
            })
            .ok_or("missing LOCALAPPDATA and USERPROFILE")?;
        Ok(base.join("Morphz").join("Browser"))
    }

    pub(in crate::browser_use::native) fn private_dir(path: &Path) -> Result<()> {
        fs::create_dir_all(path)?;
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_dir() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0) {
            return Err("browser home must be a private directory".into());
        }
        let sid = current_user_sid()?;
        let sddl = format!("D:P(A;OICI;FA;;;{sid})");
        let sd = security_descriptor_from_sddl(&sddl)?;
        let mut present = 0;
        let mut defaulted = 0;
        let mut dacl: *mut ACL = null_mut();
        if unsafe { GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted) } == 0
            || present == 0
            || dacl.is_null()
        {
            return Err("failed to construct private directory ACL".into());
        }
        let wide_path = to_wide_null(path.as_os_str());
        let status = unsafe {
            SetNamedSecurityInfoW(
                wide_path.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                dacl,
                null(),
            )
        };
        if status != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(status as i32).into());
        }
        Ok(())
    }

    pub(in crate::browser_use::native) fn write_atomic(
        path: &Path,
        bytes: &[u8],
        suffix: &str,
    ) -> Result<()> {
        let tmp = path.with_extension(suffix);
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(&tmp)?;
        let written = (|| -> io::Result<()> {
            f.write_all(bytes)?;
            f.sync_all()
        })();
        drop(f);
        if let Err(err) = written {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        let from = to_wide_null(tmp.as_os_str());
        let to = to_wide_null(path.as_os_str());
        let moved = unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if moved == 0 {
            let err = io::Error::last_os_error();
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        Ok(())
    }

    pub(in crate::browser_use::native) fn file_identity_matches(
        _path: &Path,
        _file: &fs::File,
    ) -> Result<bool> {
        // On Windows, callers hold an exclusive invite.lock around read + close + remove.
        Ok(true)
    }

    pub(in crate::browser_use::native) fn prepare_stdio_binary() {
        // Chrome/Edge Native Messaging prefixes every message with a 4-byte LE length.
        // Without _O_BINARY, Windows CRT translates 0x0A and truncates at 0x1A.
        unsafe {
            let _ = _setmode(0, _O_BINARY);
            let _ = _setmode(1, _O_BINARY);
        }
    }

    fn set_hkcu_default_sz(subkey: &str, value: &Path) -> Result<()> {
        let wide_key = to_wide_null(OsStr::new(subkey));
        let wide_val = to_wide_null(value.as_os_str());
        let byte_len = u32::try_from(wide_val.len() * std::mem::size_of::<u16>())
            .map_err(|_| "registry value too large")?;
        let mut hkey: HKEY = 0;
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                wide_key.as_ptr(),
                0,
                null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                null(),
                &mut hkey,
                null_mut(),
            )
        };
        if status != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(status as i32).into());
        }
        let set_status = unsafe {
            RegSetValueExW(
                hkey,
                null(),
                0,
                REG_SZ,
                wide_val.as_ptr().cast::<u8>(),
                byte_len,
            )
        };
        unsafe {
            RegCloseKey(hkey);
        }
        if set_status != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(set_status as i32).into());
        }
        Ok(())
    }

    pub(in crate::browser_use::native) fn install_manifests(
        base: &Path,
        exe: &Path,
        host_name: &str,
        origins: &[&str],
        temp_suffix: &str,
    ) -> Result<()> {
        let bytes = manifest_bytes(exe, host_name, origins)?;
        let manifest_path = base.join(format!("{host_name}.json"));
        write_manifest_checked(&manifest_path, &bytes, host_name, origins, temp_suffix)?;
        for subkey in [
            format!(r"Software\Google\Chrome\NativeMessagingHosts\{host_name}"),
            format!(r"Software\Microsoft\Edge\NativeMessagingHosts\{host_name}"),
            format!(r"Software\Chromium\NativeMessagingHosts\{host_name}"),
            format!(r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\{host_name}"),
        ] {
            set_hkcu_default_sz(&subkey, &manifest_path)?;
        }
        Ok(())
    }

    fn pipe_name(base: &Path, profile: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(base.to_string_lossy().to_ascii_lowercase().as_bytes());
        hasher.update([0]);
        hasher.update(profile.as_bytes());
        let digest = format!("{:x}", hasher.finalize());
        format!(r"\\.\pipe\morphz-browser-{}", &digest[..24])
    }

    pub(in crate::browser_use::native) fn endpoint_is_ready(base: &Path, profile: &str) -> bool {
        is_host_locked(&lock_path(base, profile))
    }

    fn create_pipe_instance(
        name: &str,
        sd: &LocalAllocGuard,
        first: bool,
    ) -> Result<NamedPipeServer> {
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: 0,
        };
        let mut opts = ServerOptions::new();
        opts.reject_remote_clients(true);
        if first {
            opts.first_pipe_instance(true);
        }
        let server = unsafe {
            opts.create_with_security_attributes_raw(
                name,
                (&mut attrs as *mut SECURITY_ATTRIBUTES).cast(),
            )
        }?;
        Ok(server)
    }

    pub(in crate::browser_use::native) struct LocalListener {
        name: String,
        sd: LocalAllocGuard,
        current: NamedPipeServer,
    }

    impl LocalListener {
        pub(in crate::browser_use::native) fn bind(base: &Path, profile: &str) -> Result<Self> {
            let sid = current_user_sid()?;
            let sd = security_descriptor_from_sddl(&format!("D:P(A;;GA;;;{sid})"))?;
            let name = pipe_name(base, profile);
            let current = create_pipe_instance(&name, &sd, true)?;
            Ok(Self { name, sd, current })
        }

        pub(in crate::browser_use::native) async fn accept(&mut self) -> Result<NamedPipeServer> {
            self.current.connect().await?;
            let next = create_pipe_instance(&self.name, &self.sd, false)?;
            Ok(std::mem::replace(&mut self.current, next))
        }
    }

    pub(in crate::browser_use::native) async fn connect_local(
        base: &Path,
        profile: &str,
    ) -> Result<NamedPipeClient> {
        let name = pipe_name(base, profile);
        for attempt in 0..PIPE_CONNECT_ATTEMPTS {
            match ClientOptions::new().open(&name) {
                Ok(client) => return Ok(client),
                Err(err)
                    if err.raw_os_error() == Some(ERROR_PIPE_BUSY as i32)
                        && attempt + 1 < PIPE_CONNECT_ATTEMPTS =>
                {
                    tokio::time::sleep(Duration::from_millis(PIPE_CONNECT_RETRY_MS)).await;
                }
                Err(_) => {
                    return Err("paired browser offline; reconnect the selected profile".into());
                }
            }
        }
        Err("paired browser offline; reconnect the selected profile".into())
    }
}
