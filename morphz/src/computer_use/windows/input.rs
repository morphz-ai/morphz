//! Physical input dispatch for Windows: prefers background UIA Invoke/Scroll
//! when the target window is not focused, enforces UIPI & occlusion guards,
//! and dispatches mouse/Unicode/VK events via SendInput with self-tick tracking.
use super::super::protocol::{
    screen_to_sendinput_abs, window_point_to_screen, windows_semantic_shortcut, windows_vk_for_key,
    windows_vk_for_modifier, ControlLedger, VK_RETURN,
};
use super::uia::UiaSession;
use super::win32;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetSystemMetrics, WindowFromPoint, GA_ROOT, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

fn send_inputs(ledger: &mut ControlLedger, inputs: &[INPUT]) -> bool {
    if inputs.is_empty() {
        return true;
    }
    ledger.note_injected_input(win32::last_input_tick(), Instant::now());
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    ledger.note_injected_input(win32::last_input_tick(), Instant::now());
    sent as usize == inputs.len()
}

fn mouse_input(
    flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS,
    abs: (i32, i32),
    data: u32,
) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: abs.0,
                dy: abs.1,
                mouseData: data,
                dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_vk_input(vk: u16, up: bool) -> INPUT {
    let mut flags = Default::default();
    if up {
        flags = KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_unicode_input(unit: u16, up: bool) -> INPUT {
    let flags = if up {
        KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
    } else {
        KEYEVENTF_UNICODE
    };
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn virtual_desktop() -> (i32, i32, i32, i32) {
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

fn point_hits_window(hwnd: HWND, screen_pt: (i32, i32)) -> bool {
    unsafe {
        let hit = WindowFromPoint(POINT {
            x: screen_pt.0,
            y: screen_pt.1,
        });
        !hit.is_invalid() && (hit == hwnd || GetAncestor(hit, GA_ROOT) == hwnd)
    }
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

pub(super) fn dispatch_physical_input(
    uia: &UiaSession,
    ledger: &mut ControlLedger,
    request: &Value,
    win: &Value,
    hwnd: HWND,
    pid: u32,
) -> Value {
    let action = request["action"].as_str().unwrap_or_default();
    if matches!(action, "menu_pick" | "menu_item") {
        return uia.menu_action(hwnd, pid, request);
    }
    if matches!(action, "clipboard_read" | "clipboard_write") {
        return win32::clipboard_action(request);
    }
    let is_front = win32::is_foreground_window(hwnd);

    if request.get("x").is_some() {
        let Some(bounds) = bounds_from_value(&win["bounds"]) else {
            return json!({"error": "window_bounds_unavailable"});
        };
        let (Some(x), Some(y)) = (request["x"].as_f64(), request["y"].as_f64()) else {
            return json!({"error": "invalid_point"});
        };
        let Some(start) = window_point_to_screen(bounds, x, y) else {
            return json!({"error": "invalid_point"});
        };

        // Background semantic actions avoid stealing focus when possible.
        if !is_front && action == "click" {
            match uia.try_background_click(hwnd, start) {
                Ok(true) => return json!({"delivered": true, "delivery": "background_uia"}),
                Ok(false) => {}
                Err(code) => return json!({"error": code}),
            }
        }
        if !is_front && matches!(action, "scroll" | "horizontal_scroll") {
            let delta = request["delta"].as_i64().unwrap_or(0) as i32;
            if delta == 0 || !(-4096..=4096).contains(&delta) {
                return json!({"error": "invalid_delta"});
            }
            if uia.try_background_scroll(hwnd, start, action == "horizontal_scroll", delta) {
                return json!({"delivered": true, "delivery": "background_uia"});
            }
        }

        if win32::is_target_elevated_uipi(pid) {
            return json!({"error": "elevated_window_uipi_blocked"});
        }
        if !is_front {
            return json!({"error": "foreground_required"});
        }
        if !point_hits_window(hwnd, start) {
            return json!({"error": "point_unavailable"});
        }
        let (vx, vy, vw, vh) = virtual_desktop();
        let Some(abs_start) = screen_to_sendinput_abs(start.0, start.1, vx, vy, vw, vh) else {
            return json!({"error": "point_unavailable"});
        };

        match action {
            "hover" => {
                if !send_inputs(ledger, &[mouse_input(MOUSEEVENTF_MOVE, abs_start, 0)]) {
                    return json!({"error": "event_injection_failed"});
                }
            }
            "click" => {
                let seq = [
                    mouse_input(MOUSEEVENTF_MOVE, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTDOWN, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTUP, abs_start, 0),
                ];
                if !send_inputs(ledger, &seq) {
                    return json!({"error": "event_injection_failed"});
                }
            }
            "double_click" => {
                let seq = [
                    mouse_input(MOUSEEVENTF_MOVE, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTDOWN, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTUP, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTDOWN, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTUP, abs_start, 0),
                ];
                if !send_inputs(ledger, &seq) {
                    return json!({"error": "event_injection_failed"});
                }
            }
            "right_click" => {
                let seq = [
                    mouse_input(MOUSEEVENTF_MOVE, abs_start, 0),
                    mouse_input(MOUSEEVENTF_RIGHTDOWN, abs_start, 0),
                    mouse_input(MOUSEEVENTF_RIGHTUP, abs_start, 0),
                ];
                if !send_inputs(ledger, &seq) {
                    return json!({"error": "event_injection_failed"});
                }
            }
            "long_press" => {
                let down = [
                    mouse_input(MOUSEEVENTF_MOVE, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTDOWN, abs_start, 0),
                ];
                if !send_inputs(ledger, &down) {
                    return json!({"error": "event_injection_failed"});
                }
                let mut interrupted = false;
                for _ in 0..12 {
                    std::thread::sleep(Duration::from_millis(50));
                    if !win32::is_foreground_window(hwnd) || !point_hits_window(hwnd, start) {
                        interrupted = true;
                        break;
                    }
                }
                let _ = send_inputs(ledger, &[mouse_input(MOUSEEVENTF_LEFTUP, abs_start, 0)]);
                if interrupted {
                    return json!({"error": "gesture_interrupted_check_result"});
                }
            }
            "drag" => {
                let (Some(ex), Some(ey)) = (request["end_x"].as_f64(), request["end_y"].as_f64())
                else {
                    return json!({"error": "invalid_drag"});
                };
                let Some(end) = window_point_to_screen(bounds, ex, ey) else {
                    return json!({"error": "invalid_drag"});
                };
                if !point_hits_window(hwnd, end) {
                    return json!({"error": "point_unavailable"});
                }
                let Some(abs_end) = screen_to_sendinput_abs(end.0, end.1, vx, vy, vw, vh) else {
                    return json!({"error": "point_unavailable"});
                };
                let down = [
                    mouse_input(MOUSEEVENTF_MOVE, abs_start, 0),
                    mouse_input(MOUSEEVENTF_LEFTDOWN, abs_start, 0),
                ];
                if !send_inputs(ledger, &down) {
                    return json!({"error": "event_injection_failed"});
                }
                let mut last_abs = abs_start;
                let mut interrupted = false;
                for step in 1..=12 {
                    std::thread::sleep(Duration::from_millis(16));
                    let t = step as f64 / 12.0;
                    let sx = (start.0 as f64 + (end.0 - start.0) as f64 * t).round() as i32;
                    let sy = (start.1 as f64 + (end.1 - start.1) as f64 * t).round() as i32;
                    if !win32::is_foreground_window(hwnd) || !point_hits_window(hwnd, (sx, sy)) {
                        interrupted = true;
                        break;
                    }
                    let Some(abs_next) = screen_to_sendinput_abs(sx, sy, vx, vy, vw, vh) else {
                        interrupted = true;
                        break;
                    };
                    last_abs = abs_next;
                    let _ = send_inputs(ledger, &[mouse_input(MOUSEEVENTF_MOVE, abs_next, 0)]);
                }
                if !interrupted {
                    last_abs = abs_end;
                }
                let _ = send_inputs(ledger, &[mouse_input(MOUSEEVENTF_LEFTUP, last_abs, 0)]);
                if interrupted {
                    return json!({"error": "gesture_interrupted_check_result"});
                }
            }
            "scroll" | "horizontal_scroll" => {
                let delta = request["delta"].as_i64().unwrap_or(0) as i32;
                if delta == 0 || !(-4096..=4096).contains(&delta) {
                    return json!({"error": "invalid_delta"});
                }
                let flag = if action == "horizontal_scroll" {
                    MOUSEEVENTF_HWHEEL
                } else {
                    MOUSEEVENTF_WHEEL
                };
                let wheel_data = if action == "horizontal_scroll" {
                    (-delta) as u32
                } else {
                    delta as u32
                };
                let seq = [
                    mouse_input(MOUSEEVENTF_MOVE, abs_start, 0),
                    mouse_input(flag, abs_start, wheel_data),
                ];
                if !send_inputs(ledger, &seq) {
                    return json!({"error": "event_injection_failed"});
                }
            }
            _ => return json!({"error": "unknown_pointer"}),
        }
        return json!({"delivered": true, "delivery": "foreground_sendinput"});
    }

    // Keyboard input path.
    if !win32::is_desktop_unlocked() {
        return json!({"error": "input_precondition_changed"});
    }
    if uia.is_focused_password(hwnd) {
        return json!({"error": "secure_input_protected"});
    }
    if win32::is_target_elevated_uipi(pid) {
        return json!({"error": "elevated_window_uipi_blocked"});
    }
    if !is_front {
        return json!({"error": "foreground_required"});
    }

    match action {
        "type" => {
            let Some(text) = request["text"]
                .as_str()
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
            else {
                return json!({"error": "invalid_text"});
            };
            let mut batch: Vec<INPUT> = Vec::with_capacity(text.len() * 2);
            let mut units = text.encode_utf16().peekable();
            while let Some(u) = units.next() {
                if u == b'\r' as u16 || u == b'\n' as u16 {
                    if u == b'\r' as u16 && units.peek() == Some(&(b'\n' as u16)) {
                        let _ = units.next();
                    }
                    batch.push(key_vk_input(VK_RETURN, false));
                    batch.push(key_vk_input(VK_RETURN, true));
                } else {
                    batch.push(key_unicode_input(u, false));
                    batch.push(key_unicode_input(u, true));
                }
            }
            if !send_inputs(ledger, &batch) {
                return json!({"error": "event_injection_failed"});
            }
        }
        "key" => {
            let key = request["key"].as_str().unwrap_or_default();
            if let Some((mods, vk)) = windows_semantic_shortcut(key) {
                let mut seq = Vec::with_capacity(mods.len() * 2 + 2);
                for &m in &mods {
                    seq.push(key_vk_input(m, false));
                }
                seq.push(key_vk_input(vk, false));
                seq.push(key_vk_input(vk, true));
                for &m in mods.iter().rev() {
                    seq.push(key_vk_input(m, true));
                }
                if !send_inputs(ledger, &seq) {
                    return json!({"error": "event_injection_failed"});
                }
            } else {
                let Some(vk) = windows_vk_for_key(key) else {
                    return json!({"error": "unknown_key"});
                };
                if !send_inputs(ledger, &[key_vk_input(vk, false), key_vk_input(vk, true)]) {
                    return json!({"error": "event_injection_failed"});
                }
            }
        }
        "shortcut" => {
            let Some(mods_arr) = request["modifiers"].as_array().filter(|a| !a.is_empty()) else {
                return json!({"error": "modifiers_required"});
            };
            let mut mods: Vec<u16> = Vec::with_capacity(mods_arr.len());
            for item in mods_arr {
                let Some(name) = item.as_str() else {
                    return json!({"error": "unknown_modifier"});
                };
                let Some(vk) = windows_vk_for_modifier(name) else {
                    return json!({"error": "unknown_modifier"});
                };
                if mods.contains(&vk) {
                    return json!({"error": "unknown_modifier"});
                }
                mods.push(vk);
            }
            let Some(vk) = request["key"].as_str().and_then(windows_vk_for_key) else {
                return json!({"error": "unknown_key"});
            };
            let mut seq = Vec::with_capacity(mods.len() * 2 + 2);
            for &m in &mods {
                seq.push(key_vk_input(m, false));
            }
            seq.push(key_vk_input(vk, false));
            seq.push(key_vk_input(vk, true));
            for &m in mods.iter().rev() {
                seq.push(key_vk_input(m, true));
            }
            if !send_inputs(ledger, &seq) {
                return json!({"error": "event_injection_failed"});
            }
        }
        _ => return json!({"error": "unknown_action"}),
    }
    json!({"delivered": true, "delivery": "foreground_sendinput"})
}
