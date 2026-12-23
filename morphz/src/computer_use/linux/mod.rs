//! Linux native computer_use backend hosted on a dedicated worker thread.
//!
//! Supports X11 and XWayland sessions via runtime-loaded `libX11`/`libXtst`/
//! `libXrandr`/`libXfixes`/`libXss` plus bounded AT-SPI2 accessibility over
//! D-Bus (`zbus`), with zero compile-time C headers and zero external CLI deps.
//! Pure Wayland sessions without `DISPLAY` fail closed with an explicit reason.
use super::protocol::{detect_linux_session, ControlLedger, LinuxSessionKind};
use super::{Result, Value};
use serde_json::json;
use std::sync::mpsc::{self, Sender};
use std::sync::OnceLock;
use std::thread;
use std::time::Instant;

mod atspi;
mod capture;
mod input;
mod overlay;
mod x11;
mod x11_ffi;

struct WorkerRequest {
    payload: Value,
    reply: mpsc::Sender<Value>,
}

struct BackendHandle {
    tx: Sender<WorkerRequest>,
}

fn current_session_kind() -> LinuxSessionKind {
    detect_linux_session(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
        std::env::var("DISPLAY").ok().as_deref(),
    )
}

pub(crate) fn installed() -> bool {
    matches!(
        current_session_kind(),
        LinuxSessionKind::X11 | LinuxSessionKind::XWayland
    ) && x11_ffi::has_x11_runtime()
}

fn backend() -> Result<&'static BackendHandle> {
    static HANDLE: OnceLock<std::result::Result<BackendHandle, String>> = OnceLock::new();
    let entry = HANDLE.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<WorkerRequest>();
        let (ready_tx, ready_rx) = mpsc::channel::<std::result::Result<(), String>>();
        let spawned = thread::Builder::new()
            .name("morphz-cu-linux".into())
            .spawn(move || {
                let mut x11_session = match x11::X11Session::open() {
                    Ok(s) => s,
                    Err(e) => {
                        let _ = ready_tx.send(Err(e.to_string()));
                        return;
                    }
                };
                let atspi = atspi::AtspiSession::connect();
                let mut ledger = ControlLedger::new();
                let mut frames = capture::FrameCache::default();
                let mut overlay = overlay::OverlayController::new();
                let _ = ready_tx.send(Ok(()));
                while let Ok(req) = rx.recv() {
                    let response = handle_request(
                        &mut x11_session,
                        &atspi,
                        &mut ledger,
                        &mut frames,
                        &mut overlay,
                        &req.payload,
                    );
                    let _ = req.reply.send(response);
                }
                overlay.hide_all(&mut x11_session);
            });
        if spawned.is_err() {
            return Err("computer_use_worker_failed".into());
        }
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(BackendHandle { tx }),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("computer_use_worker_exited".into()),
        }
    });
    entry.as_ref().map_err(|e| e.clone().into())
}

pub(crate) fn perform(request: Value) -> Result<Value> {
    let session = current_session_kind();
    if session == LinuxSessionKind::WaylandOnly {
        if request["action"] == "status" {
            return Ok(json!({
                "protocol": 3,
                "verified_peer": true,
                "local_control": true,
                "platform": "linux",
                "session_type": session.as_str(),
                "supported": false,
                "reason": "wayland_x11_session_required",
                "locked": false,
                "screen_capture": false,
                "accessibility": false,
            }));
        }
        return Err("wayland_x11_session_required".into());
    }
    if session == LinuxSessionKind::Headless {
        if request["action"] == "status" {
            return Ok(json!({
                "protocol": 3,
                "verified_peer": true,
                "local_control": true,
                "platform": "linux",
                "session_type": session.as_str(),
                "supported": false,
                "reason": "display_unavailable",
                "locked": false,
                "screen_capture": false,
                "accessibility": false,
            }));
        }
        return Err("display_unavailable".into());
    }
    let handle = backend()?;
    let (reply_tx, reply_rx) = mpsc::channel();
    handle
        .tx
        .send(WorkerRequest {
            payload: request,
            reply: reply_tx,
        })
        .map_err(|_| "computer_use_worker_unavailable")?;
    let response = reply_rx
        .recv()
        .map_err(|_| "computer_use_worker_disconnected")?;
    if let Some(error) = response["error"].as_str() {
        return Err(error.to_string().into());
    }
    Ok(response)
}

fn bounds_from_value(value: &Value) -> Option<[i32; 4]> {
    let arr = value.as_array()?;
    if arr.len() != 4 {
        return None;
    }
    Some([
        arr[0].as_i64()? as i32,
        arr[1].as_i64()? as i32,
        arr[2].as_i64()? as i32,
        arr[3].as_i64()? as i32,
    ])
}

fn handle_request(
    x11: &mut x11::X11Session,
    atspi: &atspi::AtspiSession,
    ledger: &mut ControlLedger,
    frames: &mut capture::FrameCache,
    overlay: &mut overlay::OverlayController,
    request: &Value,
) -> Value {
    let now = Instant::now();
    let session = current_session_kind();
    let action = request["action"].as_str().unwrap_or_default();
    if action == "control_status" {
        let mode = request["controller"].as_str().unwrap_or_default();
        let Some(window) = request["window"].as_str() else {
            return json!({"error": "invalid_control_status"});
        };
        if !matches!(mode, "agent" | "human" | "paused" | "stopped") {
            return json!({"error": "invalid_control_status"});
        }
        if matches!(mode, "human" | "agent") && atspi.is_screen_locked() {
            return json!({"error": "screen_locked"});
        }
        if matches!(mode, "paused" | "stopped") {
            frames.remove_window(window);
            overlay.hide(x11, window);
        }
        let had = ledger.mode(mode, window, now);
        if !had && mode != "stopped" {
            return json!({"error": "local_user_control"});
        }
        if mode == "stopped" && ledger.summary(now).is_empty() {
            frames.clear();
            overlay.hide_all(x11);
        }
        return json!({});
    }
    if action == "status" {
        let mut status = json!({
            "protocol": 3,
            "verified_peer": true,
            "local_control": true,
            "platform": "linux",
            "session_type": session.as_str(),
            "supported": true,
            "locked": atspi.is_screen_locked(),
            "screen_capture": true,
            "accessibility": atspi.is_available(),
            "xtest": x11.libs.has_xtest(),
        });
        if session == LinuxSessionKind::XWayland {
            status["wayland_native_windows_unsupported"] = json!(true);
        }
        return status;
    }
    if atspi.is_screen_locked() {
        return json!({"error": "screen_locked"});
    }
    if action == "windows" {
        return x11.enumerate_windows(request["after"].as_str());
    }
    if action == "displays" {
        return x11.list_displays();
    }
    if action == "launch" {
        let id = request["app_id"]
            .as_str()
            .or_else(|| request["bundle_id"].as_str())
            .unwrap_or_default();
        return x11::launch_app(id);
    }

    let Some(window_key) = request["window"].as_str() else {
        return json!({"error": "window_unavailable"});
    };
    let Some((win, win_info)) = x11.lookup_window(window_key) else {
        return json!({"error": "window_unavailable"});
    };
    if let Some(expected) = request.get("expected") {
        if expected != &win_info {
            return json!({"error": "window_changed"});
        }
    }
    let Some(bounds) = bounds_from_value(&win_info["bounds"]) else {
        return json!({"error": "window_bounds_unavailable"});
    };
    let pid = win_info["pid"].as_u64().unwrap_or(0) as u32;
    let title = win_info["title"].as_str().unwrap_or_default();
    let is_operator = request["operator"].as_bool().unwrap_or(false);
    let controller = if is_operator { "human" } else { "agent" };
    let epoch = is_operator
        .then(|| request["view_epoch"].as_str())
        .flatten();
    let observe = action == "observe";
    let preview = action == "preview";

    if observe || preview {
        if !request["local_control"].as_bool().unwrap_or(false) {
            return json!({"error": "update_runtime_for_local_control"});
        }
        let Some(revision) = ledger.before_capture(window_key, epoch, now) else {
            return json!({"error": "local_user_control"});
        };
        let max_side = request["max_side"].as_u64().unwrap_or(1280) as u32;
        let previous = request["previous"].as_str();
        let mut out =
            capture::capture_window(x11, window_key, win, bounds, max_side, previous, frames);
        if out.get("error").is_some() {
            if atspi.is_screen_locked() || x11.lookup_window(window_key).is_none() {
                return json!({"error": "window_changed"});
            }
            return out;
        }
        out["source"] = win_info.clone();
        let is_front = x11.is_foreground_window(win);
        out["foreground"] = json!(is_front);
        if observe {
            let tree = atspi.controls(pid, title, bounds, request["cursor"].as_str());
            if let Some(obj) = tree.as_object() {
                if let Some(out_obj) = out.as_object_mut() {
                    for (k, v) in obj {
                        out_obj.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        if preview && is_operator {
            let menu = atspi.detect_shown_menu(pid, title, bounds);
            out["text_input"] =
                json!(menu.is_none() && atspi.is_focused_text_input(pid, title, bounds));
            if let Some(ref m) = menu {
                let offset = request["menu_offset"].as_u64().unwrap_or(0) as usize;
                atspi.menu_page(&mut out, m, offset);
            }
        } else if observe {
            if let Some(m) = atspi.detect_shown_menu(pid, title, bounds) {
                let offset = request["menu_offset"].as_u64().unwrap_or(0) as usize;
                atspi.menu_page(&mut out, &m, offset);
            }
        }
        let physical_tick = if is_operator || !is_front {
            None
        } else {
            x11.last_input_tick()
        };
        let expected_rev = (!revision.is_empty()).then_some(revision.as_str());
        let Some(next_rev) = ledger.check(
            &win_info,
            controller,
            epoch,
            physical_tick,
            expected_rev,
            is_operator,
            now,
        ) else {
            return json!({"error": "local_user_control"});
        };
        overlay.show(x11, window_key, bounds, is_operator);
        out["local_revision"] = json!(next_rev);
        return out;
    }

    if request.get("expected").is_none() {
        return json!({"error": "observe_first"});
    }
    let expected_rev = request["local_revision"].as_str().filter(|s| !s.is_empty());
    let is_front = x11.is_foreground_window(win);
    let physical_tick = if is_operator || !is_front {
        None
    } else {
        x11.last_input_tick()
    };
    if expected_rev.is_none()
        || ledger
            .check(
                &win_info,
                controller,
                None,
                physical_tick,
                expected_rev,
                is_operator,
                now,
            )
            .is_none()
    {
        return json!({"error": "local_user_control_observe_again"});
    }
    if matches!(
        action,
        "focus" | "move_window" | "resize_window" | "minimize" | "zoom"
    ) {
        return x11.manage_window(request, win);
    }
    if matches!(
        action,
        "press" | "show_menu" | "set_value" | "read_text" | "replace_text" | "set_scroll"
    ) {
        return atspi.element_action(pid, title, bounds, request);
    }
    input::dispatch_physical_input(x11, atspi, ledger, request, &win_info, win, pid, bounds)
}
