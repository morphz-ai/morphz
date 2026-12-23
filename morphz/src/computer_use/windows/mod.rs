//! Windows native computer_use backend hosted on a dedicated MTA COM thread.
use super::protocol::ControlLedger;
use super::{Result, Value};
use serde_json::json;
use std::sync::mpsc::{self, Sender};
use std::sync::OnceLock;
use std::thread;
use std::time::Instant;

mod capture;
mod input;
mod overlay;
mod uia;
mod win32;

struct WorkerRequest {
    payload: Value,
    reply: mpsc::Sender<Value>,
}

struct BackendHandle {
    tx: Sender<WorkerRequest>,
}

fn backend() -> Result<&'static BackendHandle> {
    static HANDLE: OnceLock<std::result::Result<BackendHandle, String>> = OnceLock::new();
    let entry = HANDLE.get_or_init(|| {
        win32::ensure_dpi_aware();
        let (tx, rx) = mpsc::channel::<WorkerRequest>();
        let (ready_tx, ready_rx) = mpsc::channel::<std::result::Result<(), String>>();
        let spawned = thread::Builder::new()
            .name("morphz-cu-win-mta".into())
            .spawn(move || {
                let Some(uia) = uia::UiaSession::new() else {
                    let _ = ready_tx.send(Err("ui_automation_unavailable".into()));
                    return;
                };
                let mut ledger = ControlLedger::new();
                let mut frames = capture::FrameCache::default();
                let mut overlay = overlay::OverlayController::new();
                let _ = ready_tx.send(Ok(()));
                while let Ok(req) = rx.recv() {
                    let response =
                        handle_request(&uia, &mut ledger, &mut frames, &mut overlay, &req.payload);
                    let _ = req.reply.send(response);
                }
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

pub(crate) fn installed() -> bool {
    win32::has_interactive_window_station()
}

pub(crate) fn perform(request: Value) -> Result<Value> {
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
    uia: &uia::UiaSession,
    ledger: &mut ControlLedger,
    frames: &mut capture::FrameCache,
    overlay: &mut overlay::OverlayController,
    request: &Value,
) -> Value {
    let now = Instant::now();
    let action = request["action"].as_str().unwrap_or_default();
    if action == "control_status" {
        let mode = request["controller"].as_str().unwrap_or_default();
        let Some(window) = request["window"].as_str() else {
            return json!({"error": "invalid_control_status"});
        };
        if !matches!(mode, "agent" | "human" | "paused" | "stopped") {
            return json!({"error": "invalid_control_status"});
        }
        if matches!(mode, "human" | "agent") && !win32::is_desktop_unlocked() {
            return json!({"error": "screen_locked"});
        }
        if matches!(mode, "paused" | "stopped") {
            frames.remove_window(window);
            overlay.hide(window);
        }
        let had = ledger.mode(mode, window, now);
        if !had && mode != "stopped" {
            return json!({"error": "local_user_control"});
        }
        if mode == "stopped" && ledger.summary(now).is_empty() {
            frames.clear();
            overlay.hide_all();
        }
        return json!({});
    }
    if action == "status" {
        return json!({
            "protocol": 3,
            "verified_peer": true,
            "local_control": true,
            "platform": "windows",
            "supported": true,
            "locked": !win32::is_desktop_unlocked(),
            "screen_capture": true,
            "accessibility": true,
        });
    }
    if !win32::is_desktop_unlocked() {
        return json!({"error": "screen_locked"});
    }
    if action == "windows" {
        return win32::enumerate_windows(request["after"].as_str())
            .unwrap_or_else(|e| json!({"error": e.to_string()}));
    }
    if action == "displays" {
        return win32::list_displays().unwrap_or_else(|e| json!({"error": e.to_string()}));
    }
    if action == "launch" {
        let id = request["app_id"]
            .as_str()
            .or_else(|| request["bundle_id"].as_str())
            .unwrap_or_default();
        return win32::launch_app(id);
    }

    let Some(window_key) = request["window"].as_str() else {
        return json!({"error": "window_unavailable"});
    };
    let Some((hwnd, win)) = win32::lookup_window(window_key) else {
        return json!({"error": "window_unavailable"});
    };
    if let Some(expected) = request.get("expected") {
        if expected != &win {
            return json!({"error": "window_changed"});
        }
    }
    let pid = win["pid"].as_u64().unwrap_or(0) as u32;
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
        let Some(bounds) = bounds_from_value(&win["bounds"]) else {
            return json!({"error": "window_bounds_unavailable"});
        };
        let max_side = request["max_side"].as_u64().unwrap_or(1280) as u32;
        let previous = request["previous"].as_str();
        let mut out = capture::capture_window(window_key, hwnd, bounds, max_side, previous, frames);
        if out.get("error").is_some() {
            if !win32::is_desktop_unlocked() || win32::lookup_window(window_key).is_none() {
                return json!({"error": "window_changed"});
            }
            return out;
        }
        out["source"] = win.clone();
        let is_front = win32::is_foreground_window(hwnd);
        out["foreground"] = json!(is_front);
        if observe {
            let tree = uia.controls(hwnd, request["cursor"].as_str());
            if let Some(obj) = tree.as_object() {
                if let Some(out_obj) = out.as_object_mut() {
                    for (k, v) in obj {
                        out_obj.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        if preview && is_operator {
            let menu = uia.detect_shown_menu(hwnd, pid);
            out["text_input"] = json!(menu.is_none() && uia.is_focused_text_input(hwnd));
            if let Some(ref m) = menu {
                let offset = request["menu_offset"].as_u64().unwrap_or(0) as usize;
                uia.menu_page(&mut out, m, offset);
            }
        } else if observe {
            if let Some(m) = uia.detect_shown_menu(hwnd, pid) {
                let offset = request["menu_offset"].as_u64().unwrap_or(0) as usize;
                uia.menu_page(&mut out, &m, offset);
            }
        }
        let physical_tick = if is_operator || !is_front {
            None
        } else {
            Some(win32::last_input_tick())
        };
        let expected_rev = (!revision.is_empty()).then_some(revision.as_str());
        let Some(next_rev) = ledger.check(
            &win,
            controller,
            epoch,
            physical_tick,
            expected_rev,
            is_operator,
            now,
        ) else {
            return json!({"error": "local_user_control"});
        };
        overlay.show(window_key, bounds, is_operator);
        out["local_revision"] = json!(next_rev);
        return out;
    }

    if request.get("expected").is_none() {
        return json!({"error": "observe_first"});
    }
    let expected_rev = request["local_revision"].as_str().filter(|s| !s.is_empty());
    let is_front = win32::is_foreground_window(hwnd);
    let physical_tick = if is_operator || !is_front {
        None
    } else {
        Some(win32::last_input_tick())
    };
    if expected_rev.is_none()
        || ledger
            .check(
                &win,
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
        return win32::manage_window(request, hwnd, pid);
    }
    if matches!(
        action,
        "press" | "show_menu" | "set_value" | "read_text" | "replace_text" | "set_scroll"
    ) {
        return uia.element_action(hwnd, &win, request);
    }
    input::dispatch_physical_input(uia, ledger, request, &win, hwnd, pid)
}
