//! X11/EWMH session wrapper: bounded window enumeration, anti-reuse 4-part keys,
//! display layout (XRandR), stacking hit-tests, window management, idle ticks,
//! built-in X11 clipboard (zero external CLI deps), and safe `.desktop` launcher.
use super::super::protocol::{
    compute_last_input_tick, format_window_key, is_blocked_linux_shell_app,
    parse_desktop_entry_exec, parse_proc_stat_starttime, parse_window_key, parse_wm_class_bytes,
    utf16_clipboard_page,
};
use super::super::Result;
use super::x11_ffi::{
    clear_x11_error, take_x11_error, Atom, Display, Window, X11Libs, XClientMessageEvent, XEvent,
    XSetWindowAttributes, XWindowAttributes, ANY_PROPERTY_TYPE, CLIENT_MESSAGE, COPY_FROM_PARENT,
    CURRENT_TIME, CW_EVENT_MASK, INPUT_OUTPUT, IS_VIEWABLE, NONE, PROPERTY_CHANGE_MASK,
    PROPERTY_DELETE, PROPERTY_NEW_VALUE, PROPERTY_NOTIFY, PROP_MODE_REPLACE, QUEUED_ALREADY,
    SELECTION_CLEAR, SELECTION_NOTIFY, SELECTION_REQUEST, SUBSTRUCTURE_NOTIFY_MASK,
    SUBSTRUCTURE_REDIRECT_MASK,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::ffi::{c_int, c_long, c_uchar, c_ulong, c_void, CString};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicI64, Ordering},
    mpsc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_WINDOWS_PAGE: usize = 16;
const MAX_CLIPBOARD_BYTES: usize = 1_048_576;
const MAX_PROP_WORDS: c_long = 16_384;

pub(super) struct X11Atoms {
    pub net_client_list_stacking: Atom,
    pub net_client_list: Atom,
    pub net_active_window: Atom,
    pub net_wm_pid: Atom,
    pub net_wm_name: Atom,
    pub net_wm_state: Atom,
    pub net_wm_state_hidden: Atom,
    pub net_wm_state_maximized_vert: Atom,
    pub net_wm_state_maximized_horz: Atom,
    pub net_wm_window_type: Atom,
    pub net_wm_window_type_desktop: Atom,
    pub net_wm_window_type_dock: Atom,
    pub net_wm_window_type_splash: Atom,
    pub net_wm_window_type_tooltip: Atom,
    pub net_wm_window_type_notification: Atom,
    pub wm_name: Atom,
    pub wm_class: Atom,
    pub utf8_string: Atom,
    pub string_atom: Atom,
    pub text_atom: Atom,
    pub targets: Atom,
    pub incr: Atom,
    pub clipboard: Atom,
    pub clip_prop: Atom,
}

impl X11Atoms {
    fn intern(libs: &X11Libs, dpy: *mut Display, name: &str) -> Atom {
        let c_name = CString::new(name).unwrap();
        unsafe { (libs.x_intern_atom)(dpy, c_name.as_ptr(), 0) }
    }

    fn load(libs: &X11Libs, dpy: *mut Display) -> Self {
        Self {
            net_client_list_stacking: Self::intern(libs, dpy, "_NET_CLIENT_LIST_STACKING"),
            net_client_list: Self::intern(libs, dpy, "_NET_CLIENT_LIST"),
            net_active_window: Self::intern(libs, dpy, "_NET_ACTIVE_WINDOW"),
            net_wm_pid: Self::intern(libs, dpy, "_NET_WM_PID"),
            net_wm_name: Self::intern(libs, dpy, "_NET_WM_NAME"),
            net_wm_state: Self::intern(libs, dpy, "_NET_WM_STATE"),
            net_wm_state_hidden: Self::intern(libs, dpy, "_NET_WM_STATE_HIDDEN"),
            net_wm_state_maximized_vert: Self::intern(libs, dpy, "_NET_WM_STATE_MAXIMIZED_VERT"),
            net_wm_state_maximized_horz: Self::intern(libs, dpy, "_NET_WM_STATE_MAXIMIZED_HORZ"),
            net_wm_window_type: Self::intern(libs, dpy, "_NET_WM_WINDOW_TYPE"),
            net_wm_window_type_desktop: Self::intern(libs, dpy, "_NET_WM_WINDOW_TYPE_DESKTOP"),
            net_wm_window_type_dock: Self::intern(libs, dpy, "_NET_WM_WINDOW_TYPE_DOCK"),
            net_wm_window_type_splash: Self::intern(libs, dpy, "_NET_WM_WINDOW_TYPE_SPLASH"),
            net_wm_window_type_tooltip: Self::intern(libs, dpy, "_NET_WM_WINDOW_TYPE_TOOLTIP"),
            net_wm_window_type_notification: Self::intern(
                libs,
                dpy,
                "_NET_WM_WINDOW_TYPE_NOTIFICATION",
            ),
            wm_name: Self::intern(libs, dpy, "WM_NAME"),
            wm_class: Self::intern(libs, dpy, "WM_CLASS"),
            utf8_string: Self::intern(libs, dpy, "UTF8_STRING"),
            string_atom: Self::intern(libs, dpy, "STRING"),
            text_atom: Self::intern(libs, dpy, "TEXT"),
            targets: Self::intern(libs, dpy, "TARGETS"),
            incr: Self::intern(libs, dpy, "INCR"),
            clipboard: Self::intern(libs, dpy, "CLIPBOARD"),
            clip_prop: Self::intern(libs, dpy, "MORPHZ_CLIPBOARD_DATA"),
        }
    }
}

struct ClipboardOwner {
    stop_tx: mpsc::Sender<()>,
    handle: Option<thread::JoinHandle<()>>,
}

impl Drop for ClipboardOwner {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(());
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

pub(super) struct X11Session {
    pub libs: &'static X11Libs,
    pub dpy: *mut Display,
    pub screen: c_int,
    pub root: Window,
    pub atoms: X11Atoms,
    clip_window: Window,
    clip_owner: Option<ClipboardOwner>,
    clip_seq: AtomicI64,
    last_clip_hash: Mutex<u64>,
    overlay_xids: HashSet<Window>,
    self_pid: u32,
}

impl Drop for X11Session {
    fn drop(&mut self) {
        self.clip_owner.take();
        unsafe {
            if self.clip_window != 0 {
                let _ = (self.libs.x_destroy_window)(self.dpy, self.clip_window);
            }
            let _ = (self.libs.x_close_display)(self.dpy);
        }
    }
}

fn short_text(s: String) -> String {
    if s.chars().count() <= 256 {
        s
    } else {
        let mut out: String = s.chars().take(255).collect();
        out.push('…');
        out
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl X11Session {
    pub(super) fn open() -> Result<Self> {
        let libs = X11Libs::get().ok_or("x11_unavailable")?;
        let dpy = unsafe { (libs.x_open_display)(std::ptr::null()) };
        if dpy.is_null() {
            return Err("x11_display_open_failed".into());
        }
        let screen = unsafe { (libs.x_default_screen)(dpy) };
        let root = unsafe { (libs.x_root_window)(dpy, screen) };
        let atoms = X11Atoms::load(libs, dpy);
        let mut attrs = XSetWindowAttributes {
            event_mask: PROPERTY_CHANGE_MASK,
            ..Default::default()
        };
        let clip_window = unsafe {
            (libs.x_create_window)(
                dpy,
                root,
                -10,
                -10,
                1,
                1,
                0,
                COPY_FROM_PARENT,
                INPUT_OUTPUT,
                std::ptr::null_mut(),
                CW_EVENT_MASK,
                &mut attrs,
            )
        };
        unsafe {
            let _ = (libs.x_sync)(dpy, 0);
        }
        Ok(Self {
            libs,
            dpy,
            screen,
            root,
            atoms,
            clip_window,
            clip_owner: None,
            clip_seq: AtomicI64::new(1),
            last_clip_hash: Mutex::new(0),
            overlay_xids: HashSet::new(),
            self_pid: std::process::id(),
        })
    }

    pub(super) fn set_overlay_xids(&mut self, xids: HashSet<Window>) {
        self.overlay_xids = xids;
    }

    fn get_prop_raw(
        &self,
        win: Window,
        prop: Atom,
        req_type: Atom,
        delete: bool,
        max_words: c_long,
    ) -> Option<(Atom, c_int, Vec<u8>)> {
        let mut actual_type: Atom = 0;
        let mut actual_format: c_int = 0;
        let mut nitems: c_ulong = 0;
        let mut bytes_after: c_ulong = 0;
        let mut data: *mut c_uchar = std::ptr::null_mut();
        clear_x11_error();
        let status = unsafe {
            (self.libs.x_get_window_property)(
                self.dpy,
                win,
                prop,
                0,
                max_words,
                if delete { 1 } else { 0 },
                req_type,
                &mut actual_type,
                &mut actual_format,
                &mut nitems,
                &mut bytes_after,
                &mut data,
            )
        };
        if status != 0 || data.is_null() {
            return None;
        }
        let byte_len = match actual_format {
            8 => nitems as usize,
            16 => (nitems as usize) * 2,
            // Classic 64-bit Xlib rule: format 32 returns c_ulong elements!
            32 => (nitems as usize) * std::mem::size_of::<c_ulong>(),
            _ => {
                unsafe {
                    let _ = (self.libs.x_free)(data.cast::<c_void>());
                }
                return None;
            }
        };
        let bytes = unsafe { std::slice::from_raw_parts(data, byte_len).to_vec() };
        unsafe {
            let _ = (self.libs.x_free)(data.cast::<c_void>());
        }
        if take_x11_error() != 0 {
            return None;
        }
        Some((actual_type, actual_format, bytes))
    }

    fn get_ulong_list(&self, win: Window, prop: Atom) -> Vec<c_ulong> {
        let Some((_, 32, bytes)) =
            self.get_prop_raw(win, prop, ANY_PROPERTY_TYPE, false, MAX_PROP_WORDS)
        else {
            return Vec::new();
        };
        let elem = std::mem::size_of::<c_ulong>();
        bytes
            .chunks_exact(elem)
            .map(|c| {
                let mut arr = [0u8; std::mem::size_of::<c_ulong>()];
                arr.copy_from_slice(c);
                c_ulong::from_ne_bytes(arr)
            })
            .collect()
    }

    fn get_string_prop(&self, win: Window, prop: Atom) -> Option<String> {
        let (_, 8, bytes) = self.get_prop_raw(win, prop, ANY_PROPERTY_TYPE, false, 1024)? else {
            return None;
        };
        let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        let text = String::from_utf8_lossy(&bytes[..end]).into_owned();
        if text.is_empty() {
            None
        } else {
            Some(short_text(text))
        }
    }

    pub(super) fn client_list_top_down(&self) -> Vec<Window> {
        let mut list = self.get_ulong_list(self.root, self.atoms.net_client_list_stacking);
        if list.is_empty() {
            list = self.get_ulong_list(self.root, self.atoms.net_client_list);
        }
        // EWMH stores bottom-to-top stacking order; reverse for top-down hit testing.
        list.reverse();
        list.into_iter()
            .filter(|w| *w != 0 && !self.overlay_xids.contains(w))
            .collect()
    }

    pub(super) fn window_bounds(&self, win: Window) -> Option<[i32; 4]> {
        clear_x11_error();
        let mut attrs = XWindowAttributes::default();
        let ok = unsafe { (self.libs.x_get_window_attributes)(self.dpy, win, &mut attrs) };
        if ok == 0 || take_x11_error() != 0 {
            return None;
        }
        if attrs.map_state != IS_VIEWABLE || attrs.width <= 0 || attrs.height <= 0 {
            return None;
        }
        let mut rx: c_int = 0;
        let mut ry: c_int = 0;
        let mut child: Window = 0;
        clear_x11_error();
        let translated = unsafe {
            (self.libs.x_translate_coordinates)(
                self.dpy, win, self.root, 0, 0, &mut rx, &mut ry, &mut child,
            )
        };
        if translated == 0 || take_x11_error() != 0 {
            return None;
        }
        Some([rx, ry, attrs.width, attrs.height])
    }

    fn is_ignored_window(&self, win: Window) -> bool {
        let states = self.get_ulong_list(win, self.atoms.net_wm_state);
        if states.contains(&self.atoms.net_wm_state_hidden) {
            return true;
        }
        let wtypes = self.get_ulong_list(win, self.atoms.net_wm_window_type);
        for t in wtypes {
            if t == self.atoms.net_wm_window_type_desktop
                || t == self.atoms.net_wm_window_type_dock
                || t == self.atoms.net_wm_window_type_splash
                || t == self.atoms.net_wm_window_type_tooltip
                || t == self.atoms.net_wm_window_type_notification
            {
                return true;
            }
        }
        false
    }

    fn proc_identity(pid: u32) -> Option<(u32, u32, String)> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (hi, lo) = parse_proc_stat_starttime(&stat)?;
        let comm = std::fs::read_to_string(format!("/proc/{pid}/comm"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("pid-{pid}"));
        Some((hi, lo, short_text(comm)))
    }

    fn window_title(&self, win: Window) -> String {
        self.get_string_prop(win, self.atoms.net_wm_name)
            .or_else(|| self.get_string_prop(win, self.atoms.wm_name))
            .unwrap_or_default()
    }

    fn window_class_app(&self, win: Window) -> Option<String> {
        let (_, 8, bytes) =
            self.get_prop_raw(win, self.atoms.wm_class, ANY_PROPERTY_TYPE, false, 256)?
        else {
            return None;
        };
        parse_wm_class_bytes(&bytes).map(short_text)
    }

    pub(super) fn describe_window(&self, win: Window) -> Option<Value> {
        if win == 0 || self.overlay_xids.contains(&win) || self.is_ignored_window(win) {
            return None;
        }
        let bounds = self.window_bounds(win)?;
        let pid_vals = self.get_ulong_list(win, self.atoms.net_wm_pid);
        let pid = pid_vals.first().copied().unwrap_or(0) as u32;
        if pid == 0 {
            return None;
        }
        let (hi, lo, comm) = Self::proc_identity(pid)?;
        let app = self.window_class_app(win).unwrap_or(comm);
        #[allow(clippy::unnecessary_cast)]
        let key = format_window_key(win as u64, pid, hi, lo);
        #[allow(clippy::unnecessary_cast)]
        Some(json!({
            "window": key,
            "pid": pid,
            "number": win as u64,
            "bounds": bounds,
            "app": app,
            "title": self.window_title(win),
        }))
    }

    pub(super) fn lookup_window(&self, key: &str) -> Option<(Window, Value)> {
        let (xid_val, expected_pid, expected_hi, expected_lo) = parse_window_key(key)?;
        let xid = xid_val as Window;
        let info = self.describe_window(xid)?;
        let (got_xid, got_pid, got_hi, got_lo) = parse_window_key(info["window"].as_str()?)?;
        if got_xid == xid_val
            && got_pid == expected_pid
            && got_hi == expected_hi
            && got_lo == expected_lo
        {
            Some((xid, info))
        } else {
            None
        }
    }

    pub(super) fn enumerate_windows(&self, after: Option<&str>) -> Value {
        if let Some(cursor) = after {
            if self.lookup_window(cursor).is_none() {
                return json!({"error": "window_cursor_expired"});
            }
        }
        let mut all = Vec::new();
        for xid in self.client_list_top_down() {
            if let Some(info) = self.describe_window(xid) {
                if info["pid"].as_u64() != Some(self.self_pid as u64) {
                    all.push(info);
                }
            }
        }
        let start = match after {
            Some(cursor) => match all
                .iter()
                .position(|w| w["window"].as_str() == Some(cursor))
            {
                Some(idx) => idx + 1,
                None => return json!({"error": "window_cursor_expired"}),
            },
            None => 0,
        };
        let page: Vec<Value> = all
            .into_iter()
            .skip(start)
            .take(MAX_WINDOWS_PAGE + 1)
            .collect();
        if page.len() > MAX_WINDOWS_PAGE {
            let out = page[..MAX_WINDOWS_PAGE].to_vec();
            let next = out
                .last()
                .and_then(|w| w["window"].as_str())
                .map(str::to_owned);
            json!({"windows": out, "after": next})
        } else {
            json!({"windows": page})
        }
    }

    pub(super) fn list_displays(&self) -> Value {
        if let (Some(get_monitors), Some(free_monitors)) =
            (self.libs.xrr_get_monitors, self.libs.xrr_free_monitors)
        {
            let mut count: c_int = 0;
            clear_x11_error();
            let ptr = unsafe { get_monitors(self.dpy, self.root, 1, &mut count) };
            if !ptr.is_null() && count > 0 && take_x11_error() == 0 {
                let mut displays = Vec::with_capacity(count as usize);
                unsafe {
                    for m in std::slice::from_raw_parts(ptr, count as usize) {
                        displays.push(json!({
                            "bounds": [m.x, m.y, m.width, m.height],
                            "main": m.primary != 0,
                        }));
                    }
                    free_monitors(ptr);
                }
                return json!({"displays": displays});
            }
            if !ptr.is_null() {
                unsafe { free_monitors(ptr) };
            }
        }
        let w = unsafe { (self.libs.x_display_width)(self.dpy, self.screen) };
        let h = unsafe { (self.libs.x_display_height)(self.dpy, self.screen) };
        if w > 0 && h > 0 {
            json!({"displays": [{"bounds": [0, 0, w, h], "main": true}]})
        } else {
            json!({"error": "display_list_unavailable"})
        }
    }

    pub(super) fn active_window(&self) -> Window {
        self.get_ulong_list(self.root, self.atoms.net_active_window)
            .first()
            .copied()
            .unwrap_or(0)
    }

    pub(super) fn is_foreground_window(&self, win: Window) -> bool {
        win != 0 && self.active_window() == win
    }

    pub(super) fn point_hits_window(&self, target: Window, pt: (i32, i32)) -> bool {
        for win in self.client_list_top_down() {
            if self.is_ignored_window(win) {
                continue;
            }
            let Some(b) = self.window_bounds(win) else {
                continue;
            };
            if pt.0 >= b[0] && pt.0 < b[0] + b[2] && pt.1 >= b[1] && pt.1 < b[1] + b[3] {
                return win == target;
            }
        }
        false
    }

    fn send_ewmh_client_message(
        &self,
        target: Window,
        message_type: Atom,
        data: [c_long; 5],
    ) -> bool {
        let mut ev = XEvent {
            xclient: XClientMessageEvent {
                type_: CLIENT_MESSAGE,
                serial: 0,
                send_event: 1,
                display: self.dpy,
                window: target,
                message_type,
                format: 32,
                data,
            },
        };
        clear_x11_error();
        let ok = unsafe {
            (self.libs.x_send_event)(
                self.dpy,
                self.root,
                0,
                SUBSTRUCTURE_REDIRECT_MASK | SUBSTRUCTURE_NOTIFY_MASK,
                &mut ev,
            )
        };
        unsafe {
            let _ = (self.libs.x_sync)(self.dpy, 0);
        }
        ok != 0 && take_x11_error() == 0
    }

    fn point_intersects_any_display(&self, x: i32, y: i32, w: i32, h: i32) -> bool {
        let list = self.list_displays();
        let Some(displays) = list["displays"].as_array() else {
            return true;
        };
        displays.iter().any(|d| {
            let Some(b) = d["bounds"].as_array() else {
                return false;
            };
            let (dx, dy, dw, dh) = (
                b[0].as_i64().unwrap_or(0) as i32,
                b[1].as_i64().unwrap_or(0) as i32,
                b[2].as_i64().unwrap_or(0) as i32,
                b[3].as_i64().unwrap_or(0) as i32,
            );
            x < dx + dw && x + w > dx && y < dy + dh && y + h > dy
        })
    }

    pub(super) fn manage_window(&self, request: &Value, win: Window) -> Value {
        let action = request["action"].as_str().unwrap_or_default();
        match action {
            "focus" => {
                // Source indication 2 = pager/user-directed tool.
                let _ = self.send_ewmh_client_message(
                    win,
                    self.atoms.net_active_window,
                    [2, CURRENT_TIME as c_long, 0, 0, 0],
                );
                clear_x11_error();
                unsafe {
                    let _ = (self.libs.x_raise_window)(self.dpy, win);
                    let _ = (self.libs.x_sync)(self.dpy, 0);
                }
                let _ = take_x11_error();
                for _ in 0..10 {
                    if self.is_foreground_window(win) {
                        return json!({"delivered": true});
                    }
                    thread::sleep(Duration::from_millis(25));
                }
                json!({"error": "activation_failed"})
            }
            "minimize" => {
                clear_x11_error();
                let ok = unsafe { (self.libs.x_iconify_window)(self.dpy, win, self.screen) };
                unsafe {
                    let _ = (self.libs.x_sync)(self.dpy, 0);
                }
                if ok != 0 && take_x11_error() == 0 {
                    json!({"delivered": true})
                } else {
                    json!({"error": "window_minimize_failed"})
                }
            }
            "zoom" => {
                // _NET_WM_STATE_TOGGLE = 2
                if self.send_ewmh_client_message(
                    win,
                    self.atoms.net_wm_state,
                    [
                        2,
                        self.atoms.net_wm_state_maximized_vert as c_long,
                        self.atoms.net_wm_state_maximized_horz as c_long,
                        1,
                        0,
                    ],
                ) {
                    json!({"delivered": true})
                } else {
                    json!({"error": "window_zoom_failed"})
                }
            }
            "move_window" => {
                let Some(left) = request["left"].as_i64().map(|v| v as i32) else {
                    return json!({"error": "window_geometry_invalid"});
                };
                let Some(top) = request["top"].as_i64().map(|v| v as i32) else {
                    return json!({"error": "window_geometry_invalid"});
                };
                let Some(bounds) = self.window_bounds(win) else {
                    return json!({"error": "window_bounds_unavailable"});
                };
                if !self.point_intersects_any_display(left, top, bounds[2], 28) {
                    return json!({"error": "window_outside_displays"});
                }
                clear_x11_error();
                unsafe {
                    let _ = (self.libs.x_move_window)(self.dpy, win, left, top);
                    let _ = (self.libs.x_sync)(self.dpy, 0);
                }
                if take_x11_error() == 0 {
                    json!({"delivered": true})
                } else {
                    json!({"error": "window_move_failed"})
                }
            }
            "resize_window" => {
                let Some(width) = request["width"]
                    .as_i64()
                    .map(|v| v as u32)
                    .filter(|&v| v > 0)
                else {
                    return json!({"error": "window_geometry_invalid"});
                };
                let Some(height) = request["height"]
                    .as_i64()
                    .map(|v| v as u32)
                    .filter(|&v| v > 0)
                else {
                    return json!({"error": "window_geometry_invalid"});
                };
                clear_x11_error();
                unsafe {
                    let _ = (self.libs.x_resize_window)(self.dpy, win, width, height);
                    let _ = (self.libs.x_sync)(self.dpy, 0);
                }
                if take_x11_error() == 0 {
                    json!({"delivered": true})
                } else {
                    json!({"error": "window_resize_failed"})
                }
            }
            _ => json!({"error": "unknown_window_action"}),
        }
    }

    pub(super) fn last_input_tick(&self) -> Option<u32> {
        let (alloc, query) = (self.libs.xss_alloc_info?, self.libs.xss_query_info?);
        clear_x11_error();
        let info = unsafe { alloc() };
        if info.is_null() {
            return None;
        }
        let status = unsafe { query(self.dpy, self.root, info) };
        #[allow(clippy::unnecessary_cast)]
        let idle_ms = unsafe { (*info).idle as u64 };
        unsafe {
            let _ = (self.libs.x_free)(info.cast::<c_void>());
        }
        if status == 0 || take_x11_error() != 0 {
            return None;
        }
        Some(compute_last_input_tick(now_ms(), idle_ms))
    }

    fn read_clipboard_bytes(&self) -> Option<Vec<u8>> {
        let owner = unsafe { (self.libs.x_get_selection_owner)(self.dpy, self.atoms.clipboard) };
        if owner == 0 {
            return None;
        }
        for target in [self.atoms.utf8_string, self.atoms.string_atom] {
            clear_x11_error();
            unsafe {
                let _ =
                    (self.libs.x_delete_property)(self.dpy, self.clip_window, self.atoms.clip_prop);
                let _ = (self.libs.x_convert_selection)(
                    self.dpy,
                    self.atoms.clipboard,
                    target,
                    self.atoms.clip_prop,
                    self.clip_window,
                    CURRENT_TIME,
                );
                let _ = (self.libs.x_flush)(self.dpy);
            }
            let deadline = Instant::now() + Duration::from_millis(250);
            while Instant::now() < deadline {
                if unsafe { (self.libs.x_events_queued)(self.dpy, QUEUED_ALREADY) } > 0 {
                    let mut ev = XEvent { pad: [0; 24] };
                    unsafe {
                        let _ = (self.libs.x_next_event)(self.dpy, &mut ev);
                    }
                    if unsafe { ev.type_ } == SELECTION_NOTIFY {
                        let sev = unsafe { ev.xselection };
                        if sev.property == NONE {
                            break;
                        }
                        let Some((actual_type, _, mut data)) = self.get_prop_raw(
                            self.clip_window,
                            self.atoms.clip_prop,
                            ANY_PROPERTY_TYPE,
                            true,
                            (MAX_CLIPBOARD_BYTES / 4) as c_long,
                        ) else {
                            break;
                        };
                        if actual_type == self.atoms.incr {
                            // Incremental clipboard transfer with strict 1MB cap.
                            data.clear();
                            let incr_deadline = Instant::now() + Duration::from_millis(1000);
                            while Instant::now() < incr_deadline && data.len() < MAX_CLIPBOARD_BYTES
                            {
                                if unsafe { (self.libs.x_events_queued)(self.dpy, QUEUED_ALREADY) }
                                    == 0
                                {
                                    thread::sleep(Duration::from_millis(5));
                                    continue;
                                }
                                let mut pev = XEvent { pad: [0; 24] };
                                unsafe {
                                    let _ = (self.libs.x_next_event)(self.dpy, &mut pev);
                                }
                                if unsafe { pev.type_ } == PROPERTY_NOTIFY {
                                    let p = unsafe { pev.xproperty };
                                    if p.atom == self.atoms.clip_prop
                                        && p.state == PROPERTY_NEW_VALUE
                                    {
                                        let Some((_, _, chunk)) = self.get_prop_raw(
                                            self.clip_window,
                                            self.atoms.clip_prop,
                                            ANY_PROPERTY_TYPE,
                                            true,
                                            (MAX_CLIPBOARD_BYTES / 4) as c_long,
                                        ) else {
                                            break;
                                        };
                                        if chunk.is_empty() {
                                            break;
                                        }
                                        let remaining = MAX_CLIPBOARD_BYTES - data.len();
                                        data.extend_from_slice(
                                            &chunk[..chunk.len().min(remaining)],
                                        );
                                    }
                                }
                            }
                        }
                        return Some(data);
                    }
                } else {
                    unsafe {
                        let _ = (self.libs.x_sync)(self.dpy, 0);
                    }
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }
        None
    }

    fn write_clipboard_bytes(&mut self, bytes: Vec<u8>) -> bool {
        self.clip_owner.take();
        let libs = self.libs;
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let (ready_tx, ready_rx) = mpsc::channel::<bool>();
        let handle = thread::Builder::new()
            .name("morphz-x11-clip".into())
            .spawn(move || {
                let dpy = unsafe { (libs.x_open_display)(std::ptr::null()) };
                if dpy.is_null() {
                    let _ = ready_tx.send(false);
                    return;
                }
                let screen = unsafe { (libs.x_default_screen)(dpy) };
                let root = unsafe { (libs.x_root_window)(dpy, screen) };
                let atoms = X11Atoms::load(libs, dpy);
                let mut attrs = XSetWindowAttributes::default();
                let win = unsafe {
                    (libs.x_create_window)(
                        dpy,
                        root,
                        -10,
                        -10,
                        1,
                        1,
                        0,
                        COPY_FROM_PARENT,
                        INPUT_OUTPUT,
                        std::ptr::null_mut(),
                        0,
                        &mut attrs,
                    )
                };
                unsafe {
                    let _ = (libs.x_set_selection_owner)(dpy, atoms.clipboard, win, CURRENT_TIME);
                    let _ = (libs.x_sync)(dpy, 0);
                }
                let owned = unsafe { (libs.x_get_selection_owner)(dpy, atoms.clipboard) } == win;
                let _ = ready_tx.send(owned);
                if !owned {
                    unsafe {
                        let _ = (libs.x_destroy_window)(dpy, win);
                        let _ = (libs.x_close_display)(dpy);
                    }
                    return;
                }
                while stop_rx.try_recv().is_err() {
                    if unsafe { (libs.x_events_queued)(dpy, QUEUED_ALREADY) } == 0 {
                        unsafe {
                            let _ = (libs.x_sync)(dpy, 0);
                        }
                        thread::sleep(Duration::from_millis(15));
                        continue;
                    }
                    let mut ev = XEvent { pad: [0; 24] };
                    unsafe {
                        let _ = (libs.x_next_event)(dpy, &mut ev);
                    }
                    let ev_type = unsafe { ev.type_ };
                    if ev_type == SELECTION_CLEAR {
                        break;
                    }
                    if ev_type == SELECTION_REQUEST {
                        let req = unsafe { ev.xselectionrequest };
                        let mut prop = req.property;
                        if prop == NONE {
                            prop = req.target;
                        }
                        let reply_prop = if req.target == atoms.targets {
                            let targets: [Atom; 4] = [
                                atoms.targets,
                                atoms.utf8_string,
                                atoms.string_atom,
                                atoms.text_atom,
                            ];
                            unsafe {
                                let _ = (libs.x_change_property)(
                                    dpy,
                                    req.requestor,
                                    prop,
                                    4, // XA_ATOM
                                    32,
                                    PROP_MODE_REPLACE,
                                    targets.as_ptr().cast::<c_uchar>(),
                                    targets.len() as c_int,
                                );
                            }
                            prop
                        } else if req.target == atoms.utf8_string
                            || req.target == atoms.string_atom
                            || req.target == atoms.text_atom
                        {
                            unsafe {
                                let _ = (libs.x_change_property)(
                                    dpy,
                                    req.requestor,
                                    prop,
                                    req.target,
                                    8,
                                    PROP_MODE_REPLACE,
                                    bytes.as_ptr(),
                                    bytes.len() as c_int,
                                );
                            }
                            prop
                        } else {
                            NONE
                        };
                        let mut notify = XEvent {
                            xselection: super::x11_ffi::XSelectionEvent {
                                type_: SELECTION_NOTIFY,
                                serial: 0,
                                send_event: 1,
                                display: dpy,
                                requestor: req.requestor,
                                selection: req.selection,
                                target: req.target,
                                property: reply_prop,
                                time: req.time,
                            },
                        };
                        unsafe {
                            let _ = (libs.x_send_event)(dpy, req.requestor, 0, 0, &mut notify);
                            let _ = (libs.x_flush)(dpy);
                        }
                    }
                }
                let _ = PROPERTY_DELETE;
                unsafe {
                    let _ = (libs.x_destroy_window)(dpy, win);
                    let _ = (libs.x_close_display)(dpy);
                }
            });
        let Ok(handle) = handle else {
            return false;
        };
        let ok = ready_rx
            .recv_timeout(Duration::from_millis(500))
            .unwrap_or(false);
        if ok {
            self.clip_owner = Some(ClipboardOwner {
                stop_tx,
                handle: Some(handle),
            });
            true
        } else {
            let _ = stop_tx.send(());
            let _ = handle.join();
            false
        }
    }

    pub(super) fn clipboard_action(&mut self, request: &Value) -> Value {
        let action = request["action"].as_str().unwrap_or_default();
        if action == "clipboard_write" {
            let text = request["text"].as_str().unwrap_or_default();
            if text.is_empty() {
                return json!({"error": "empty_text"});
            }
            if self.write_clipboard_bytes(text.as_bytes().to_vec()) {
                return json!({"delivered": true});
            }
            return json!({"error": "clipboard_write_unknown"});
        }
        let Some(bytes) = self.read_clipboard_bytes() else {
            return json!({"error": "clipboard_no_plain_text"});
        };
        let hash = fnv1a_64(&bytes);
        let revision = {
            let mut last = self.last_clip_hash.lock().unwrap();
            if *last != hash {
                *last = hash;
                self.clip_seq.fetch_add(1, Ordering::Relaxed) + 1
            } else {
                self.clip_seq.load(Ordering::Relaxed)
            }
        };
        let offset = request["offset"].as_u64().unwrap_or(0) as usize;
        if offset > 0 && request["revision"].as_i64() != Some(revision) {
            return json!({"error": "clipboard_changed"});
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();
        utf16_clipboard_page(&text, offset, revision)
            .unwrap_or_else(|e| json!({"error": e.to_string()}))
    }
}

fn desktop_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(data_home) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(data_home).join("applications"));
    } else if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(home).join(".local/share/applications"));
    }
    if let Some(data_dirs) = std::env::var_os("XDG_DATA_DIRS").filter(|v| !v.is_empty()) {
        for part in std::env::split_paths(&data_dirs) {
            dirs.push(part.join("applications"));
        }
    } else {
        dirs.push(PathBuf::from("/usr/local/share/applications"));
        dirs.push(PathBuf::from("/usr/share/applications"));
    }
    dirs
}

fn resolve_desktop_exec(app_id: &str) -> Option<(String, Vec<String>)> {
    let stem = app_id.strip_suffix(".desktop").unwrap_or(app_id);
    let candidate_names = [format!("{stem}.desktop"), format!("{app_id}.desktop")];
    for dir in desktop_search_dirs() {
        for name in &candidate_names {
            let path = dir.join(name);
            if path.is_file() {
                if let Ok(contents) = std::fs::read_to_string(&path) {
                    if let Some(parsed) = parse_desktop_entry_exec(&contents) {
                        return Some(parsed);
                    }
                }
            }
        }
    }
    None
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub(super) fn launch_app(app_id: &str) -> Value {
    if app_id.is_empty()
        || app_id.len() > 255
        || app_id.contains("..")
        || app_id.contains(['/', '\\', '\0'])
    {
        return json!({"error": "invalid_app_id"});
    }
    if is_blocked_linux_shell_app(app_id) {
        return json!({"error": "application_blocked"});
    }
    let (program, args) = if let Some(pair) = resolve_desktop_exec(app_id) {
        pair
    } else if let Some(bin) = find_in_path(app_id) {
        let path_str = bin.to_string_lossy().into_owned();
        if is_blocked_linux_shell_app(&path_str) {
            return json!({"error": "application_blocked"});
        }
        (path_str, Vec::new())
    } else {
        return json!({"error": "application_not_found"});
    };
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match cmd.spawn() {
        Ok(child) => json!({"delivered": true, "pid": child.id()}),
        Err(_) => json!({"error": "launch_failed"}),
    }
}
