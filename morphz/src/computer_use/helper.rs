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

pub(super) fn app() -> Option<PathBuf> {
    let name = "Morphz Computer Use.app";
    let local = std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|p| p.join("Applications").join(name));
    let bundled = std::env::current_exe().ok().and_then(|path| {
        let contents = path.parent()?.parent()?.parent()?;
        path.ends_with("Contents/Resources/bin/morphz")
            .then(|| contents.join("Helpers").join(name))
    });
    bundled
        .into_iter()
        .chain(local)
        .chain([Path::new("/Applications").join(name)])
        .find(|p| p.is_dir())
}

fn connect(app: &Path) -> Result<BufReader<UnixStream>> {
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
        || app.join("Contents/MacOS/MorphzComputer").canonicalize()?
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
    if status["protocol"] != 2 {
        return Err("update Morphz Computer Use on this Mac before controlling windows".into());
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
    fn wrong_protocol_never_opens_a_control_channel() {
        let (socket, mut peer) = UnixStream::pair().unwrap();
        peer.write_all(b"{\"protocol\":1}\n").unwrap();
        let mut reader = BufReader::new(socket);
        assert!(pairing_status(&mut reader)
            .unwrap_err()
            .to_string()
            .contains("update"));
    }
}
