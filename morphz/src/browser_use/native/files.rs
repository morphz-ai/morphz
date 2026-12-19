//! Task-local file exchange. A browser download event confers no read access.
//! Only the authenticated work owner can reuse a collected version.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};

pub(super) struct Pending(PathBuf);
impl Drop for Pending {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
pub(super) enum Exchange {
    None,
    Save {
        file: File,
        partial: Pending,
        dest: PathBuf,
        handle: String,
        sha: Sha256,
        offset: u64,
    },
    Load {
        file: File,
        info: Value,
        offset: u64,
    },
}
pub(super) fn filename(text: Option<&str>) -> Result<&str> {
    let name = text.ok_or("missing filename")?;
    if matches!(name, "." | ".." | "")
        || name.len() > 255
        || name.contains(['/', ':', '\\', '<', '>', '"', '|', '?', '*'])
        || name.ends_with([' ', '.'])
        || name.chars().any(char::is_control)
    {
        return Err("invalid browser filename".into());
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        return Err("invalid browser filename".into());
    }
    Ok(name)
}
fn storage(base: &Path, work: &Work, profile: &Value) -> Result<PathBuf> {
    let digest = Sha256::digest(serde_json::to_vec(&(&work.owner, profile))?);
    let dir = base.join("files").join(format!("{digest:x}"));
    private(&dir)?;
    Ok(dir)
}
impl Exchange {
    pub(super) async fn prepare(base: &Path, work: &Work, t: &Value) -> Result<Self> {
        let cmd = &t["command"];
        match cmd["type"].as_str() {
            Some("collect") => {
                let name = filename(cmd["name"].as_str())?;
                let handle = random()?;
                let dir = storage(base, work, &t["profile"])?.join(&handle);
                private(&dir)?;
                let dest = dir.join("payload").join(name);
                private(dest.parent().unwrap())?;
                let tmp = dir.join("pending");
                let file = File::create_new(&tmp).await?;
                Ok(Self::Save {
                    file,
                    partial: Pending(tmp),
                    dest,
                    handle,
                    sha: Sha256::new(),
                    offset: 0,
                })
            }
            Some("upload") => {
                let handle = id(cmd["file"].as_str().ok_or("missing task file ID")?)?;
                let dir = storage(base, work, &t["profile"])?.join(handle);
                let info: Value = from_slice(
                    &tokio::fs::read(dir.join("receipt"))
                        .await
                        .map_err(|_| "select a file collected by this task")?,
                )?;
                let name = filename(info["name"].as_str())?;
                let path = dir.join("payload").join(name);
                if !tokio::fs::symlink_metadata(&path).await?.is_file() {
                    return Err("browser file changed".into());
                }
                Self::capture(
                    base,
                    &path.canonicalize()?,
                    info.get("version").and_then(Value::as_str),
                    handle,
                )
                .await
            }
            _ => Ok(Self::None),
        }
    }
    // Send the exact bytes whose digest was checked. The temporary file is
    // unlinked before the copy begins, including on cancellation or disconnect.
    pub(super) async fn capture(
        base: &Path,
        path: &Path,
        expected: Option<&str>,
        handle: &str,
    ) -> Result<Self> {
        let name = filename(path.file_name().and_then(|s| s.to_str()))?;
        let (opened, before) = crate::runtime::open_regular_file(path)?;
        let mut src = File::from_std(opened);
        let temp = base.join(random()?);
        #[cfg(unix)]
        let (mut file, _guard) = {
            use std::os::unix::fs::OpenOptionsExt;
            let opened = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            let guard = Pending(temp);
            tokio::fs::remove_file(&guard.0).await?;
            (File::from_std(opened), guard)
        };
        #[cfg(windows)]
        let mut file = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;
            let opened = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .share_mode(0)
                .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
                .open(&temp)?;
            File::from_std(opened)
        };
        let mut sha = Sha256::new();
        let mut bytes = 0u64;
        let mut chunk = vec![0; 49152];
        while bytes < before.len() {
            let n = (before.len() - bytes).min(49152) as usize;
            src.read_exact(&mut chunk[..n]).await?;
            sha.update(&chunk[..n]);
            file.write_all(&chunk[..n]).await?;
            bytes += n as u64;
        }
        let after = src.metadata().await?;
        let version = format!("{:x}", sha.finalize());
        if before.len() != after.len()
            || before.modified()? != after.modified()?
            || expected.is_some_and(|v| !v.eq_ignore_ascii_case(&version))
        {
            return Err("file version changed; confirm file again".into());
        }
        file.rewind().await?;
        Ok(Self::Load {
            file,
            info: json!({"name":name,"file":handle,"bytes":bytes,"version":version}),
            offset: 0,
        })
    }
    pub(super) fn uploaded(&self) -> Result<Value> {
        match self {
            Self::Load { info, offset, .. } if info["bytes"] == *offset => Ok(info.clone()),
            _ => Err("incomplete browser upload".into()),
        }
    }
    pub(super) fn input(&self) -> Value {
        if let Self::Load { info, .. } = self {
            json!({"name":info["name"],"bytes":info["bytes"]})
        } else {
            Value::Null
        }
    }
    pub(super) async fn next(&mut self, msg: Value) -> Result<Value> {
        match self {
            Self::Save {
                file, sha, offset, ..
            } if msg["offset"] == *offset => {
                let bytes =
                    STANDARD.decode(msg["chunk"].as_str().ok_or("missing download chunk")?)?;
                if bytes.is_empty() || bytes.len() > 49152 {
                    return Err("invalid download chunk".into());
                }
                file.write_all(&bytes).await?;
                sha.update(&bytes);
                *offset += bytes.len() as u64;
                Ok(json!({"offset":offset}))
            }
            Self::Load { file, info, offset } if msg["pull"] == *offset => {
                let size = info["bytes"].as_u64().ok_or("missing file length")?;
                if *offset >= size {
                    return Err("file already sent".into());
                }
                let mut part = vec![0; (size - *offset).min(49152) as usize];
                file.read_exact(&mut part).await?;
                *offset += part.len() as u64;
                Ok(json!({"part":STANDARD.encode(part),"sent":offset}))
            }
            _ => Err("file transfer sequence changed".into()),
        }
    }
    pub(super) async fn finish(self, len: u64) -> Result<Value> {
        let Self::Save {
            file,
            partial,
            dest,
            handle,
            sha,
            offset,
        } = self
        else {
            return Err("unexpected file result".into());
        };
        if len != offset {
            return Err("incomplete browser download".into());
        }
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(&partial.0, &dest).await?;
        let info = json!({"path":dest,"file":handle,"name":dest.file_name().and_then(|s|s.to_str()),"version":format!("{:x}",sha.finalize()),"bytes":offset});
        write(
            &partial.0.with_file_name("receipt"),
            &serde_json::to_vec(&info)?,
        )?;
        Ok(info)
    }
}
