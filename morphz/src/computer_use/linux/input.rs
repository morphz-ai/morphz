//! Physical input dispatch for Linux X11 using `libXtst` (`XTest`) with
//! AT-SPI2 background click preference, stacking occlusion guards, and
//! Unicode KeySym injection (zero external CLI deps like `xdotool`).
use super::super::protocol::{
    unicode_char_to_x11_keysym, window_point_to_screen, x11_keysym_for_key,
    x11_keysym_for_modifier, x11_semantic_shortcut, ControlLedger, XK_SHIFT_L,
};
use super::atspi::AtspiSession;
use super::x11::X11Session;
use super::x11_ffi::{KeyCode, KeySym, Window, CURRENT_TIME};
use serde_json::{json, Value};
use std::ffi::{c_int, c_uint, c_void};
use std::time::{Duration, Instant};

const BTN_LEFT: c_uint = 1;
const BTN_RIGHT: c_uint = 3;
const BTN_SCROLL_UP: c_uint = 4;
const BTN_SCROLL_DOWN: c_uint = 5;
const BTN_SCROLL_LEFT: c_uint = 6;
const BTN_SCROLL_RIGHT: c_uint = 7;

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

fn note_tick(x11: &X11Session, ledger: &mut ControlLedger) {
    if let Some(tick) = x11.last_input_tick() {
        ledger.note_injected_input(tick, Instant::now());
    }
}

fn fake_motion(x11: &X11Session, x: i32, y: i32) -> bool {
    let Some(f) = x11.libs.xtest_fake_motion_event else {
        return false;
    };
    unsafe {
        let ok = f(x11.dpy, x11.screen, x, y, CURRENT_TIME) != 0;
        let _ = (x11.libs.x_flush)(x11.dpy);
        ok
    }
}

fn fake_button(x11: &X11Session, button: c_uint, down: bool) -> bool {
    let Some(f) = x11.libs.xtest_fake_button_event else {
        return false;
    };
    unsafe {
        let ok = f(x11.dpy, button, if down { 1 } else { 0 }, CURRENT_TIME) != 0;
        let _ = (x11.libs.x_flush)(x11.dpy);
        ok
    }
}

fn fake_key(x11: &X11Session, keycode: KeyCode, down: bool) -> bool {
    let Some(f) = x11.libs.xtest_fake_key_event else {
        return false;
    };
    unsafe {
        let ok = f(
            x11.dpy,
            keycode as c_uint,
            if down { 1 } else { 0 },
            CURRENT_TIME,
        ) != 0;
        let _ = (x11.libs.x_flush)(x11.dpy);
        ok
    }
}

fn keysym_needs_shift(x11: &X11Session, keycode: KeyCode, sym: KeySym) -> bool {
    let unshifted = unsafe { (x11.libs.x_keycode_to_keysym)(x11.dpy, keycode, 0) };
    let shifted = unsafe { (x11.libs.x_keycode_to_keysym)(x11.dpy, keycode, 1) };
    unshifted != sym && shifted == sym
}

fn find_spare_keycode(x11: &X11Session) -> Option<(KeyCode, Vec<KeySym>, c_int)> {
    let mut min_kc: c_int = 0;
    let mut max_kc: c_int = 0;
    unsafe {
        let _ = (x11.libs.x_display_keycodes)(x11.dpy, &mut min_kc, &mut max_kc);
    }
    if min_kc <= 0 || max_kc < min_kc {
        return None;
    }
    let count = max_kc - min_kc + 1;
    let mut syms_per_kc: c_int = 0;
    let map = unsafe {
        (x11.libs.x_get_keyboard_mapping)(x11.dpy, min_kc as KeyCode, count, &mut syms_per_kc)
    };
    if map.is_null() || syms_per_kc <= 0 {
        return None;
    }
    let total = (count as usize) * (syms_per_kc as usize);
    let slice = unsafe { std::slice::from_raw_parts(map, total) };
    let mut chosen = None;
    // Prefer high unused keycodes from the end to avoid disrupting normal keys.
    for i in (0..count as usize).rev() {
        let row = &slice[i * (syms_per_kc as usize)..(i + 1) * (syms_per_kc as usize)];
        if row.iter().all(|&s| s == 0) {
            chosen = Some(((min_kc as usize + i) as KeyCode, row.to_vec(), syms_per_kc));
            break;
        }
    }
    unsafe {
        let _ = (x11.libs.x_free)(map.cast::<c_void>());
    }
    chosen
}

fn send_keysym_with_fallback(x11: &X11Session, sym: KeySym) -> bool {
    let kc = unsafe { (x11.libs.x_keysym_to_keycode)(x11.dpy, sym) };
    if kc != 0 {
        let shift = keysym_needs_shift(x11, kc, sym);
        let shift_kc = shift
            .then(|| unsafe { (x11.libs.x_keysym_to_keycode)(x11.dpy, XK_SHIFT_L) })
            .filter(|&c| c != 0);
        if let Some(skc) = shift_kc {
            let _ = fake_key(x11, skc, true);
        }
        let ok = fake_key(x11, kc, true) && fake_key(x11, kc, false);
        if let Some(skc) = shift_kc {
            let _ = fake_key(x11, skc, false);
        }
        return ok;
    }
    // Dynamically remap one spare keycode for arbitrary Unicode characters (CJK/Emoji),
    // then immediately restore the original empty mapping.
    let Some((spare_kc, original, syms_per_kc)) = find_spare_keycode(x11) else {
        return false;
    };
    let mut temp = vec![0 as KeySym; syms_per_kc as usize];
    temp[0] = sym;
    if temp.len() > 1 {
        temp[1] = sym;
    }
    unsafe {
        let _ = (x11.libs.x_change_keyboard_mapping)(
            x11.dpy,
            spare_kc as c_int,
            syms_per_kc,
            temp.as_ptr(),
            1,
        );
        let _ = (x11.libs.x_sync)(x11.dpy, 0);
    }
    std::thread::sleep(Duration::from_millis(8));
    let ok = fake_key(x11, spare_kc, true) && fake_key(x11, spare_kc, false);
    unsafe {
        let _ = (x11.libs.x_sync)(x11.dpy, 0);
        let _ = (x11.libs.x_change_keyboard_mapping)(
            x11.dpy,
            spare_kc as c_int,
            syms_per_kc,
            original.as_ptr(),
            1,
        );
        let _ = (x11.libs.x_flush)(x11.dpy);
    }
    ok
}

fn send_combo(x11: &X11Session, mods: &[KeySym], sym: KeySym) -> bool {
    let mut mod_kcs = Vec::with_capacity(mods.len());
    for &m in mods {
        let kc = unsafe { (x11.libs.x_keysym_to_keycode)(x11.dpy, m) };
        if kc == 0 {
            return false;
        }
        mod_kcs.push(kc);
    }
    let key_kc = unsafe { (x11.libs.x_keysym_to_keycode)(x11.dpy, sym) };
    if key_kc == 0 {
        return false;
    }
    for &m in &mod_kcs {
        if !fake_key(x11, m, true) {
            return false;
        }
    }
    let ok = fake_key(x11, key_kc, true) && fake_key(x11, key_kc, false);
    for &m in mod_kcs.iter().rev() {
        let _ = fake_key(x11, m, false);
    }
    ok
}

#[allow(clippy::too_many_arguments)]
pub(super) fn dispatch_physical_input(
    x11: &mut X11Session,
    atspi: &AtspiSession,
    ledger: &mut ControlLedger,
    request: &Value,
    win_info: &Value,
    win: Window,
    pid: u32,
    bounds: [i32; 4],
) -> Value {
    let action = request["action"].as_str().unwrap_or_default();
    let title = win_info["title"].as_str().unwrap_or_default();
    if matches!(action, "menu_pick" | "menu_item") {
        return atspi.menu_action(pid, title, bounds, request);
    }
    if matches!(action, "clipboard_read" | "clipboard_write") {
        return x11.clipboard_action(request);
    }
    let is_front = x11.is_foreground_window(win);

    if request.get("x").is_some() {
        let Some(win_bounds) = bounds_from_value(&win_info["bounds"]) else {
            return json!({"error": "window_bounds_unavailable"});
        };
        let (Some(x), Some(y)) = (request["x"].as_f64(), request["y"].as_f64()) else {
            return json!({"error": "invalid_point"});
        };
        let Some(start) = window_point_to_screen(win_bounds, x, y) else {
            return json!({"error": "invalid_point"});
        };

        if !is_front && action == "click" {
            match atspi.try_background_click(pid, title, win_bounds, start) {
                Ok(true) => return json!({"delivered": true, "delivery": "background_atspi"}),
                Ok(false) => {}
                Err(code) => return json!({"error": code}),
            }
        }
        if !x11.libs.has_xtest() {
            return json!({"error": "xtest_unavailable"});
        }
        if !is_front {
            return json!({"error": "foreground_required"});
        }
        if !x11.point_hits_window(win, start) {
            return json!({"error": "point_unavailable"});
        }

        note_tick(x11, ledger);
        let ok = match action {
            "hover" => fake_motion(x11, start.0, start.1),
            "click" => {
                fake_motion(x11, start.0, start.1)
                    && fake_button(x11, BTN_LEFT, true)
                    && fake_button(x11, BTN_LEFT, false)
            }
            "double_click" => {
                fake_motion(x11, start.0, start.1)
                    && fake_button(x11, BTN_LEFT, true)
                    && fake_button(x11, BTN_LEFT, false)
                    && {
                        std::thread::sleep(Duration::from_millis(35));
                        fake_button(x11, BTN_LEFT, true) && fake_button(x11, BTN_LEFT, false)
                    }
            }
            "right_click" => {
                fake_motion(x11, start.0, start.1)
                    && fake_button(x11, BTN_RIGHT, true)
                    && fake_button(x11, BTN_RIGHT, false)
            }
            "long_press" => {
                if !fake_motion(x11, start.0, start.1) || !fake_button(x11, BTN_LEFT, true) {
                    note_tick(x11, ledger);
                    return json!({"error": "event_injection_failed"});
                }
                let mut interrupted = false;
                for _ in 0..12 {
                    std::thread::sleep(Duration::from_millis(50));
                    if !x11.is_foreground_window(win) || !x11.point_hits_window(win, start) {
                        interrupted = true;
                        break;
                    }
                }
                let _ = fake_button(x11, BTN_LEFT, false);
                note_tick(x11, ledger);
                if interrupted {
                    return json!({"error": "gesture_interrupted_check_result"});
                }
                true
            }
            "drag" => {
                let (Some(ex), Some(ey)) = (request["end_x"].as_f64(), request["end_y"].as_f64())
                else {
                    return json!({"error": "invalid_drag"});
                };
                let Some(end) = window_point_to_screen(win_bounds, ex, ey) else {
                    return json!({"error": "invalid_drag"});
                };
                if !x11.point_hits_window(win, end) {
                    return json!({"error": "point_unavailable"});
                }
                if !fake_motion(x11, start.0, start.1) || !fake_button(x11, BTN_LEFT, true) {
                    note_tick(x11, ledger);
                    return json!({"error": "event_injection_failed"});
                }
                let mut interrupted = false;
                for step in 1..=12 {
                    std::thread::sleep(Duration::from_millis(16));
                    let t = step as f64 / 12.0;
                    let sx = (start.0 as f64 + (end.0 - start.0) as f64 * t).round() as i32;
                    let sy = (start.1 as f64 + (end.1 - start.1) as f64 * t).round() as i32;
                    if !x11.is_foreground_window(win) || !x11.point_hits_window(win, (sx, sy)) {
                        interrupted = true;
                        break;
                    }
                    let _ = fake_motion(x11, sx, sy);
                }
                if !interrupted {
                    let _ = fake_motion(x11, end.0, end.1);
                }
                let _ = fake_button(x11, BTN_LEFT, false);
                note_tick(x11, ledger);
                if interrupted {
                    return json!({"error": "gesture_interrupted_check_result"});
                }
                true
            }
            "scroll" | "horizontal_scroll" => {
                let delta = request["delta"].as_i64().unwrap_or(0) as i32;
                if delta == 0 || !(-4096..=4096).contains(&delta) {
                    return json!({"error": "invalid_delta"});
                }
                let btn = if action == "horizontal_scroll" {
                    if delta > 0 {
                        BTN_SCROLL_LEFT
                    } else {
                        BTN_SCROLL_RIGHT
                    }
                } else if delta > 0 {
                    BTN_SCROLL_UP
                } else {
                    BTN_SCROLL_DOWN
                };
                let steps = ((delta.abs() + 99) / 100).clamp(1, 10);
                let mut all_ok = fake_motion(x11, start.0, start.1);
                for _ in 0..steps {
                    all_ok &= fake_button(x11, btn, true) && fake_button(x11, btn, false);
                }
                all_ok
            }
            _ => return json!({"error": "unknown_pointer"}),
        };
        note_tick(x11, ledger);
        if ok {
            return json!({"delivered": true, "delivery": "foreground_xtest"});
        }
        return json!({"error": "event_injection_failed"});
    }

    // Keyboard input path.
    if atspi.is_screen_locked() {
        return json!({"error": "input_precondition_changed"});
    }
    if atspi.is_focused_password(pid, title, bounds) {
        return json!({"error": "secure_input_protected"});
    }
    if !x11.libs.has_xtest() {
        return json!({"error": "xtest_unavailable"});
    }
    if !is_front {
        return json!({"error": "foreground_required"});
    }

    note_tick(x11, ledger);
    let ok = match action {
        "type" => {
            let Some(text) = request["text"]
                .as_str()
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
            else {
                return json!({"error": "invalid_text"});
            };
            let mut all_ok = true;
            let mut chars = text.chars().peekable();
            while let Some(ch) = chars.next() {
                if ch == '\r' && chars.peek() == Some(&'\n') {
                    let _ = chars.next();
                }
                let Some(sym) = unicode_char_to_x11_keysym(ch) else {
                    all_ok = false;
                    break;
                };
                if !send_keysym_with_fallback(x11, sym) {
                    all_ok = false;
                    break;
                }
            }
            all_ok
        }
        "key" => {
            let key = request["key"].as_str().unwrap_or_default();
            if let Some((mods, sym)) = x11_semantic_shortcut(key) {
                send_combo(x11, &mods, sym)
            } else {
                let Some(sym) = x11_keysym_for_key(key) else {
                    return json!({"error": "unknown_key"});
                };
                send_keysym_with_fallback(x11, sym)
            }
        }
        "shortcut" => {
            let Some(mods_arr) = request["modifiers"].as_array().filter(|a| !a.is_empty()) else {
                return json!({"error": "modifiers_required"});
            };
            let mut mods: Vec<KeySym> = Vec::with_capacity(mods_arr.len());
            for item in mods_arr {
                let Some(name) = item.as_str() else {
                    return json!({"error": "unknown_modifier"});
                };
                let Some(sym) = x11_keysym_for_modifier(name) else {
                    return json!({"error": "unknown_modifier"});
                };
                if mods.contains(&sym) {
                    return json!({"error": "unknown_modifier"});
                }
                mods.push(sym);
            }
            let Some(sym) = request["key"].as_str().and_then(x11_keysym_for_key) else {
                return json!({"error": "unknown_key"});
            };
            send_combo(x11, &mods, sym)
        }
        _ => return json!({"error": "unknown_action"}),
    };
    note_tick(x11, ledger);
    if ok {
        json!({"delivered": true, "delivery": "foreground_xtest"})
    } else {
        json!({"error": "event_injection_failed"})
    }
}
