//! Connect to the fixed per-user app through a private, short-lived Unix
//! socket. System permission belongs to that app, never to a temporary test
//! binary. Authenticate its peer before sending anything, never replay input.
use super::{Result, Value};
use nix::libc;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

enum Connection {
    Idle,
    Connected(BufReader<UnixStream>),
    Closed,
}

static PEER: Mutex<Connection> = Mutex::new(Connection::Idle);

const BUNDLE: &str = "Morphz Computer Use.app";
const HELPER: &str = "Contents/MacOS/MorphzComputer";
const CAPABILITIES: &str = "Contents/Resources/computer-use.json";
const UPDATE: &str = "update Morphz Computer Use on this Mac (1.7 or later) for local takeover protection before controlling windows";

fn local_control(status: &Value) -> bool {
    status["protocol"] == 3 && status["local_control"] == true
}

// Discovery must not start an app or ask for permissions. An incompatible
// existing helper still owns its approvals. Never silently pick another one.
pub(super) fn compatible(app: &Path) -> bool {
    let manifest = app.join(CAPABILITIES);
    std::fs::symlink_metadata(&manifest).is_ok_and(|meta| meta.is_file() && meta.len() <= 1024)
        && std::fs::File::open(manifest)
            .ok()
            .and_then(|file| serde_json::from_reader(file.take(1025)).ok())
            .is_some_and(|info| local_control(&info))
}

pub(super) fn app() -> Option<PathBuf> {
    locate(
        std::env::current_exe().ok().as_deref(),
        std::env::var_os("HOME").as_deref().map(Path::new),
        Path::new("/Applications"),
    )
}

fn locate(exe: Option<&Path>, home: Option<&Path>, system: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let bundled = exe.and_then(|path| {
        let contents = path.parent()?.parent()?.parent()?;
        path.ends_with("Contents/Resources/bin/morphz")
            .then(|| contents.join("Helpers").join(BUNDLE))
    });
    // Keep existing approvals in preference to an unrelated Desktop upgrade.
    // Standalone Edge may reuse an installed Desktop. Never search PATH,
    // the current working directory, or an unpacked download next to Edge.
    let roots = home
        .filter(|path| path.is_absolute())
        .map(|path| path.join("Applications"))
        .into_iter()
        .chain([system.to_path_buf()]);
    bundled
        .into_iter()
        .chain(roots.clone().map(|root| root.join(BUNDLE)))
        .chain(roots.map(|root| root.join("Morphz.app/Contents/Helpers").join(BUNDLE)))
        .find(|app| {
            !app.is_symlink()
                && std::fs::symlink_metadata(app.join(HELPER))
                    .is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
        })
}

fn connect(app: &Path) -> Result<BufReader<UnixStream>> {
    if !compatible(app) {
        return Err(UPDATE.into());
    }
    // Validate the sealed app once per connection, not once per preview frame.
    // The peer path and the helper's own Runtime approval are still mandatory.
    if !std::process::Command::new("/usr/bin/codesign")
        .args([
            "--verify",
            "--strict",
            "-R=identifier \"ai.morphz.computer-use\"",
        ])
        .arg(app)
        .status()?
        .success()
    {
        return Err("invalid Morphz Computer Use application signature".into());
    }
    let dir = tempfile::Builder::new()
        .prefix("morphz-cu-")
        .tempdir_in("/tmp")?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))?;
    let path = dir.path().join("control");
    let listener = UnixListener::bind(&path)?;
    listener.set_nonblocking(true)?;
    let ok = std::process::Command::new("/usr/bin/open")
        .args(["-g", "-n"])
        .arg(app)
        .args(["--args", "--connect"])
        .arg(&path)
        .stdin(std::process::Stdio::null())
        .status()?;
    if !ok.success() {
        return Err("could not start Morphz Computer Use".into());
    }
    let deadline = Instant::now() + Duration::from_secs(8);
    let socket = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(15))
            }
            Err(e) => return Err(e.into()),
        }
    };
    let mut pid: libc::pid_t = 0;
    let mut size = std::mem::size_of_val(&pid) as libc::socklen_t;
    let mut exe = [0u8; 4096];
    // SAFETY: the socket is live and the buffers are valid for their specified sizes.
    let bytes = unsafe {
        if libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            std::ptr::addr_of_mut!(pid).cast(),
            &mut size,
        ) != 0
            || pid <= 1
        {
            return Err("cannot identify computer helper".into());
        }
        libc::proc_pidpath(pid, exe.as_mut_ptr().cast(), exe.len() as u32)
    };
    if bytes <= 0
        || app.join(HELPER).canonicalize()?
            != Path::new(std::str::from_utf8(&exe[..bytes as usize])?)
    {
        return Err("unexpected computer helper".into());
    }
    socket.set_nonblocking(false)?;
    socket.set_write_timeout(Some(Duration::from_secs(2)))?;
    socket.set_read_timeout(Some(Duration::from_secs(60)))?;
    let mut stream = BufReader::new(socket);
    // Pairing may take time. Only ask for non-sensitive status before the
    // user approves the connection. Stale input must never cross this wait.
    pairing_status(&mut stream)?;
    stream
        .get_ref()
        .set_read_timeout(Some(Duration::from_secs(6)))?;
    Ok(stream)
}

fn pairing_status(stream: &mut BufReader<UnixStream>) -> Result<()> {
    // The helper asks for peer approval before reading this first harmless
    // status request. No pending screen capture or input has crossed the socket.
    let status = match exchange(stream, &serde_json::json!({"action":"status"})) {
        Err(e) if e.downcast_ref::<std::io::Error>().is_some_and(|io| {
            matches!(io.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut)
        }) => return Err("Morphz Computer Use connection timed out. Check the connection prompt on the Mac for this execution node. No input was sent. Do not retry until the user confirms.".into()),
        result => result?,
    };
    if !local_control(&status) {
        return Err(UPDATE.into());
    }
    Ok(())
}

fn exchange(stream: &mut BufReader<UnixStream>, request: &Value) -> Result<Value> {
    let mut bytes = serde_json::to_vec(request)?;
    if bytes.len() >= 131_070 {
        return Err("computer payload too large".into());
    }
    bytes.push(b'\n');
    stream.get_mut().write_all(&bytes)?;
    let mut line = Vec::new();
    stream.take(3 * 1024 * 1024).read_until(b'\n', &mut line)?;
    if line.last() != Some(&b'\n') {
        return Err("computer helper disconnected".into());
    }
    Ok(serde_json::from_slice(&line)?)
}

pub(super) fn perform(path: &Path, request: &Value) -> Result<Value> {
    let started = Instant::now();
    let mut state = PEER.lock().map_err(|_| "computer helper unavailable")?;
    if matches!(*state, Connection::Idle) {
        *state = Connection::Connected(connect(path)?);
    }
    let Connection::Connected(stream) = &mut *state else {
        return Err("computer control stopped locally; reconnect the execution node".into());
    };
    if !matches!(
        request["action"].as_str(),
        Some("preview" | "observe" | "status" | "windows" | "displays")
    ) && started.elapsed() > Duration::from_millis(500)
    {
        return Err("input expired waiting for helper".into());
    }
    match exchange(stream, request) {
        Ok(data) => Ok(data),
        Err(_) => {
            *state = Connection::Closed;
            Err("computer control disconnected; outcome unknown, do not retry".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_reuses_desktop_without_displacing_an_existing_helper() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let system = dir.path().join("Applications");
        let home = dir.path().join("Home");
        let user = home.join("Applications");
        let install = |app: PathBuf| {
            let bin = app.join(HELPER);
            std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
            std::fs::write(&bin, b"fixture").unwrap();
            std::fs::set_permissions(bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            app
        };
        let edge = dir.path().join("Downloads/morphz-edge");
        let find = || locate(Some(&edge), Some(&home), &system);
        install(edge.parent().unwrap().join(BUNDLE));
        std::fs::create_dir_all(user.join(BUNDLE)).unwrap();
        assert_eq!(find(), None);
        let global = install(system.join("Morphz.app/Contents/Helpers").join(BUNDLE));
        assert_eq!(find(), Some(global));
        let desktop = user.join("Morphz.app/Contents");
        let nested = install(desktop.join("Helpers").join(BUNDLE));
        assert_eq!(find(), Some(nested.clone()));
        let standalone = install(system.join(BUNDLE));
        assert_eq!(find(), Some(standalone));
        let local = install(user.join(BUNDLE));
        assert_eq!(find(), Some(local));
        assert_eq!(
            locate(
                Some(&desktop.join("Resources/bin/morphz")),
                Some(&home),
                &system
            ),
            Some(nested)
        );
    }

    #[test]
    fn pending_connection_times_out_with_only_a_status_request() {
        let (socket, mut peer) = UnixStream::pair().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_millis(30)))
            .unwrap();
        let mut reader = BufReader::new(socket);
        let error = pairing_status(&mut reader).unwrap_err().to_string();
        assert!(error.contains("connection prompt") && error.contains("No input was sent"));
        drop(reader);
        let mut sent = String::new();
        peer.read_to_string(&mut sent).unwrap();
        assert_eq!(sent, "{\"action\":\"status\"}\n");
    }

    #[test]
    fn discovery_and_handshake_both_require_local_protection() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = dir.path().join(CAPABILITIES);
        std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        assert!(!compatible(dir.path()));
        for (response, allowed) in [
            (r#"{"protocol":1}"#, false),
            (r#"{"protocol":2,"local_control":true}"#, false),
            (r#"{"protocol":3}"#, false),
            (r#"{"protocol":3,"local_control":false}"#, false),
            (r#"{"protocol":3,"local_control":true}"#, true),
        ] {
            std::fs::write(&manifest, response).unwrap();
            assert_eq!(compatible(dir.path()), allowed);
            let (socket, mut peer) = UnixStream::pair().unwrap();
            writeln!(peer, "{response}").unwrap();
            let result = pairing_status(&mut BufReader::new(socket));
            assert_eq!(result.is_ok(), allowed);
            if !allowed {
                assert!(result.unwrap_err().to_string().contains("update"));
            }
            let mut sent = String::new();
            peer.read_to_string(&mut sent).unwrap();
            assert_eq!(sent, "{\"action\":\"status\"}\n");
        }
    }
}
