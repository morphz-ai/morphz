//! Win32 desktop, window enumeration, DPI awareness, UIPI integrity checks,
//! process launch, display layout, and plain-text clipboard helpers.
use super::super::protocol::{
    format_window_key, is_blocked_windows_shell_app, parse_window_key, utf16_clipboard_page,
};
use super::super::Result;
use serde_json::{json, Value};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::Once;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GlobalFree, BOOL, FILETIME, HANDLE, HGLOBAL, HWND, LPARAM, RECT,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, MonitorFromRect, HDC, HMONITOR, MONITORINFO,
    MONITOR_DEFAULTTONULL, MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber, OpenClipboard,
    SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalUnlock, GHND, GLOBAL_ALLOC_FLAGS,
};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
    KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetProcessWindowStation, GetUserObjectInformationW, OpenInputDesktop,
    DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_FLAGS, UOI_NAME, USEROBJECTFLAGS,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, CreateProcessW, GetCurrentProcess, GetCurrentProcessId, GetCurrentThreadId,
    GetProcessTimes, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_INFORMATION, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTF_USESHOWWINDOW, STARTUPINFOW,
};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindowLongW, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow,
    IsWindowVisible, IsZoomed, SetForegroundWindow, SetWindowPos, ShowWindow, GWL_EXSTYLE,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE,
    SW_SHOWNOACTIVATE, WS_EX_TOOLWINDOW,
};

const MAX_WINDOWS_PAGE: usize = 16;

pub(super) struct OwnedHandle(pub(super) HANDLE);
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0 .0.is_null() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

pub(super) fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub(super) fn ensure_dpi_aware() {
    static INIT: Once = Once::new();
    INIT.call_once(|| unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    });
}

pub(super) fn has_interactive_window_station() -> bool {
    const WSF_VISIBLE: u32 = 0x0001;
    unsafe {
        let Ok(hwinsta) = GetProcessWindowStation() else {
            return false;
        };
        let mut flags = USEROBJECTFLAGS::default();
        let mut needed: u32 = 0;
        let ok = GetUserObjectInformationW(
            HANDLE(hwinsta.0),
            UOI_FLAGS,
            Some((&mut flags as *mut USEROBJECTFLAGS).cast()),
            std::mem::size_of::<USEROBJECTFLAGS>() as u32,
            Some(&mut needed),
        );
        ok.is_ok() && (flags.dwFlags & WSF_VISIBLE) != 0
    }
}

pub(super) fn is_desktop_unlocked() -> bool {
    unsafe {
        let Ok(desk) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
        else {
            return false;
        };
        let mut buf = [0u16; 64];
        let mut needed: u32 = 0;
        let ok = GetUserObjectInformationW(
            HANDLE(desk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr().cast()),
            (buf.len() * std::mem::size_of::<u16>()) as u32,
            Some(&mut needed),
        );
        let _ = CloseDesktop(desk);
        if ok.is_err() {
            return false;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let name = String::from_utf16_lossy(&buf[..len]);
        name.eq_ignore_ascii_case("Default")
    }
}

fn process_integrity_rid(process: HANDLE) -> Option<u32> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let _guard = OwnedHandle(token);
        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed);
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        if GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buf.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
        .is_err()
        {
            return None;
        }
        let label = &*(buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>());
        let count_ptr = GetSidSubAuthorityCount(label.Label.Sid);
        if count_ptr.is_null() || *count_ptr == 0 {
            return None;
        }
        let last = (*count_ptr as u32) - 1;
        let rid_ptr = GetSidSubAuthority(label.Label.Sid, last);
        if rid_ptr.is_null() {
            return None;
        }
        Some(*rid_ptr)
    }
}

pub(super) fn is_target_elevated_uipi(pid: u32) -> bool {
    unsafe {
        let Some(self_rid) = process_integrity_rid(GetCurrentProcess()) else {
            return false;
        };
        let Ok(proc_handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            // Cannot query higher-integrity process token -> conservatively treat as elevated.
            return true;
        };
        let _guard = OwnedHandle(proc_handle);
        match process_integrity_rid(proc_handle) {
            Some(target_rid) => target_rid > self_rid,
            None => false,
        }
    }
}

pub(super) fn last_input_tick() -> u32 {
    unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut info).as_bool() {
            info.dwTime
        } else {
            0
        }
    }
}

fn short_text(s: String) -> String {
    if s.chars().count() <= 256 {
        s
    } else {
        let mut truncated: String = s.chars().take(255).collect();
        truncated.push('…');
        truncated
    }
}

pub(super) fn window_raw_rect(hwnd: HWND) -> Option<[i32; 4]> {
    unsafe {
        let mut r = RECT::default();
        GetWindowRect(hwnd, &mut r).ok()?;
        let w = r.right - r.left;
        let h = r.bottom - r.top;
        if w <= 0 || h <= 0 {
            return None;
        }
        Some([r.left, r.top, w, h])
    }
}

pub(super) fn window_bounds(hwnd: HWND) -> Option<[i32; 4]> {
    unsafe {
        let mut r = RECT::default();
        let dwm = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut r as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        );
        if dwm.is_ok() {
            let w = r.right - r.left;
            let h = r.bottom - r.top;
            if w > 0 && h > 0 {
                return Some([r.left, r.top, w, h]);
            }
        }
        window_raw_rect(hwnd)
    }
}

fn window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let copied = GetWindowTextW(hwnd, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        short_text(String::from_utf16_lossy(&buf[..copied as usize]))
    }
}

fn process_identity(pid: u32) -> Option<(u32, u32, String)> {
    unsafe {
        let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let _guard = OwnedHandle(proc_handle);
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        GetProcessTimes(
            proc_handle,
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )
        .ok()?;
        let mut buf = vec![0u16; 512];
        let mut size = buf.len() as u32;
        let app_name = if QueryFullProcessImageNameW(
            proc_handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok()
        {
            let full = String::from_utf16_lossy(&buf[..size as usize]);
            Path::new(&full)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&full)
                .to_owned()
        } else {
            format!("pid-{pid}")
        };
        Some((
            created.dwHighDateTime,
            created.dwLowDateTime,
            short_text(app_name),
        ))
    }
}

fn is_cloaked(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
    }
}

pub(super) fn describe_window(hwnd: HWND) -> Option<Value> {
    unsafe {
        if !IsWindow(hwnd).as_bool() || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool()
        {
            return None;
        }
        if is_cloaked(hwnd) {
            return None;
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return None;
        }
        let bounds = window_bounds(hwnd)?;
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return None;
        }
        let (hi, lo, app) = process_identity(pid)?;
        let hwnd_num = hwnd.0 as usize as u64;
        let key = format_window_key(hwnd_num, pid, hi, lo);
        Some(json!({
            "window": key,
            "pid": pid,
            "number": hwnd_num,
            "bounds": bounds,
            "app": app,
            "title": window_title(hwnd),
        }))
    }
}

pub(super) fn lookup_window(key: &str) -> Option<(HWND, Value)> {
    let (hwnd_val, expected_pid, expected_hi, expected_lo) = parse_window_key(key)?;
    let hwnd = HWND(hwnd_val as usize as *mut core::ffi::c_void);
    let info = describe_window(hwnd)?;
    let (got_hwnd, got_pid, got_hi, got_lo) = parse_window_key(info["window"].as_str()?)?;
    if got_hwnd == hwnd_val
        && got_pid == expected_pid
        && got_hi == expected_hi
        && got_lo == expected_lo
    {
        Some((hwnd, info))
    } else {
        None
    }
}

pub(super) fn is_foreground_window(hwnd: HWND) -> bool {
    unsafe { GetForegroundWindow() == hwnd }
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<Value>);
    if let Some(info) = describe_window(hwnd) {
        let self_pid = GetCurrentProcessId();
        if info["pid"].as_u64() != Some(self_pid as u64) {
            list.push(info);
        }
    }
    BOOL(1)
}

pub(super) fn enumerate_windows(after: Option<&str>) -> Result<Value> {
    if let Some(cursor) = after {
        if lookup_window(cursor).is_none() {
            return Ok(json!({"error": "window_cursor_expired"}));
        }
    }
    let mut all: Vec<Value> = Vec::new();
    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_proc),
            LPARAM((&mut all as *mut Vec<Value>) as isize),
        );
    }
    let start = match after {
        Some(cursor) => match all
            .iter()
            .position(|w| w["window"].as_str() == Some(cursor))
        {
            Some(idx) => idx + 1,
            None => return Ok(json!({"error": "window_cursor_expired"})),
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
        Ok(json!({"windows": out, "after": next}))
    } else {
        Ok(json!({"windows": page}))
    }
}

unsafe extern "system" fn enum_monitors_proc(
    monitor: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<Value>);
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if GetMonitorInfoW(monitor, &mut info).as_bool() {
        let r = info.rcMonitor;
        let is_main = (info.dwFlags & MONITOR_DEFAULTTOPRIMARY.0) != 0;
        list.push(json!({
            "bounds": [r.left, r.top, r.right - r.left, r.bottom - r.top],
            "main": is_main,
        }));
    }
    BOOL(1)
}

pub(super) fn list_displays() -> Result<Value> {
    let mut list: Vec<Value> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            HDC::default(),
            None,
            Some(enum_monitors_proc),
            LPARAM((&mut list as *mut Vec<Value>) as isize),
        );
    }
    if list.is_empty() {
        return Ok(json!({"error": "display_list_unavailable"}));
    }
    Ok(json!({"displays": list}))
}

pub(super) fn manage_window(request: &Value, hwnd: HWND, _pid: u32) -> Value {
    let action = request["action"].as_str().unwrap_or_default();
    unsafe {
        match action {
            "focus" => {
                if IsIconic(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                }
                let _ = SetForegroundWindow(hwnd);
                if GetForegroundWindow() != hwnd {
                    let fg = GetForegroundWindow();
                    let fg_tid = if fg.is_invalid() {
                        0
                    } else {
                        GetWindowThreadProcessId(fg, None)
                    };
                    let cur_tid = GetCurrentThreadId();
                    let attached = fg_tid != 0
                        && fg_tid != cur_tid
                        && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
                    let _ = BringWindowToTop(hwnd);
                    let _ = SetForegroundWindow(hwnd);
                    if attached {
                        let _ = AttachThreadInput(cur_tid, fg_tid, false);
                    }
                }
                if GetForegroundWindow() == hwnd {
                    json!({"delivered": true})
                } else {
                    json!({"error": "activation_failed"})
                }
            }
            "minimize" => {
                let _ = ShowWindow(hwnd, SW_MINIMIZE);
                json!({"delivered": true})
            }
            "zoom" => {
                let cmd = if IsZoomed(hwnd).as_bool() {
                    SW_RESTORE
                } else {
                    SW_MAXIMIZE
                };
                let _ = ShowWindow(hwnd, cmd);
                json!({"delivered": true})
            }
            "move_window" => {
                let Some(left) = request["left"].as_i64().map(|v| v as i32) else {
                    return json!({"error": "window_geometry_invalid"});
                };
                let Some(top) = request["top"].as_i64().map(|v| v as i32) else {
                    return json!({"error": "window_geometry_invalid"});
                };
                let Some(bounds) = window_bounds(hwnd) else {
                    return json!({"error": "window_bounds_unavailable"});
                };
                let (margin_left, margin_top) = window_raw_rect(hwnd)
                    .map(|raw| (bounds[0] - raw[0], bounds[1] - raw[1]))
                    .unwrap_or((0, 0));
                let title_rect = RECT {
                    left,
                    top,
                    right: left + bounds[2],
                    bottom: top + 28,
                };
                if MonitorFromRect(&title_rect, MONITOR_DEFAULTTONULL).is_invalid() {
                    return json!({"error": "window_outside_displays"});
                }
                match SetWindowPos(
                    hwnd,
                    HWND::default(),
                    left - margin_left,
                    top - margin_top,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                ) {
                    Ok(()) => json!({"delivered": true}),
                    Err(_) => json!({"error": "window_move_failed"}),
                }
            }
            "resize_window" => {
                let Some(width) = request["width"]
                    .as_i64()
                    .map(|v| v as i32)
                    .filter(|&v| v > 0)
                else {
                    return json!({"error": "window_geometry_invalid"});
                };
                let Some(height) = request["height"]
                    .as_i64()
                    .map(|v| v as i32)
                    .filter(|&v| v > 0)
                else {
                    return json!({"error": "window_geometry_invalid"});
                };
                let (margin_w, margin_h) = match (window_raw_rect(hwnd), window_bounds(hwnd)) {
                    (Some(raw), Some(bounds)) => (raw[2] - bounds[2], raw[3] - bounds[3]),
                    _ => (0, 0),
                };
                match SetWindowPos(
                    hwnd,
                    HWND::default(),
                    0,
                    0,
                    width + margin_w,
                    height + margin_h,
                    SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                ) {
                    Ok(()) => json!({"delivered": true}),
                    Err(_) => json!({"error": "window_resize_failed"}),
                }
            }
            _ => json!({"error": "unknown_window_action"}),
        }
    }
}

fn query_app_path_registry(root: HKEY, name: &str) -> Option<PathBuf> {
    let subkey = format!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{name}");
    let wide_subkey = to_wide_null(&subkey);
    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(root, PCWSTR(wide_subkey.as_ptr()), 0, KEY_READ, &mut hkey).is_err() {
            return None;
        }
        let mut val_type = REG_VALUE_TYPE::default();
        let mut buf = vec![0u16; 512];
        let mut byte_len = (buf.len() * std::mem::size_of::<u16>()) as u32;
        let res = RegQueryValueExW(
            hkey,
            PCWSTR::null(),
            None,
            Some(&mut val_type),
            Some(buf.as_mut_ptr().cast::<u8>()),
            Some(&mut byte_len),
        );
        let _ = RegCloseKey(hkey);
        if res.is_err() || !matches!(val_type, REG_SZ | REG_EXPAND_SZ) {
            return None;
        }
        let u16_len = (byte_len as usize) / std::mem::size_of::<u16>();
        let trimmed = &buf[..u16_len.min(buf.len())];
        let end = trimmed
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(trimmed.len());
        let raw = String::from_utf16_lossy(&trimmed[..end])
            .trim()
            .trim_matches('"')
            .to_owned();
        if raw.is_empty() {
            None
        } else {
            Some(PathBuf::from(raw))
        }
    }
}

fn resolve_windows_executable(app_id: &str) -> Option<PathBuf> {
    let exe_name = if app_id.to_ascii_lowercase().ends_with(".exe") {
        app_id.to_owned()
    } else {
        format!("{app_id}.exe")
    };
    if let Some(p) = query_app_path_registry(HKEY_CURRENT_USER, &exe_name) {
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = query_app_path_registry(HKEY_LOCAL_MACHINE, &exe_name) {
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(sys_root) = std::env::var_os("SystemRoot") {
        let candidate = PathBuf::from(sys_root).join("System32").join(&exe_name);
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
    if is_blocked_windows_shell_app(app_id) {
        return json!({"error": "application_blocked"});
    }
    if app_id.contains('!') {
        let target = format!(r"shell:AppsFolder\{app_id}");
        let op = to_wide_null("open");
        let file = to_wide_null(&target);
        let hinst = unsafe {
            ShellExecuteW(
                HWND::default(),
                PCWSTR(op.as_ptr()),
                PCWSTR(file.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNOACTIVATE,
            )
        };
        if (hinst.0 as isize) > 32 {
            return json!({"delivered": true});
        }
        return json!({"error": "application_not_found"});
    }
    let Some(exe) = resolve_windows_executable(app_id) else {
        return json!({"error": "application_not_found"});
    };
    let mut cmdline = to_wide_null(&format!("\"{}\"", exe.to_string_lossy()));
    let app_wide = to_wide_null(&exe.to_string_lossy());
    let si = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        dwFlags: STARTF_USESHOWWINDOW,
        wShowWindow: SW_SHOWNOACTIVATE.0 as u16,
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    let created = unsafe {
        CreateProcessW(
            PCWSTR(app_wide.as_ptr()),
            PWSTR(cmdline.as_mut_ptr()),
            None,
            None,
            false,
            Default::default(),
            None,
            None,
            &si,
            &mut pi,
        )
    };
    if created.is_err() {
        return json!({"error": "launch_failed"});
    }
    let pid = pi.dwProcessId;
    unsafe {
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
    }
    json!({"delivered": true, "pid": pid})
}

pub(super) fn clipboard_action(request: &Value) -> Value {
    let action = request["action"].as_str().unwrap_or_default();
    unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return json!({"error": "clipboard_busy"});
        }
        let result = if action == "clipboard_write" {
            let text = request["text"].as_str().unwrap_or_default();
            if text.is_empty() {
                json!({"error": "empty_text"})
            } else {
                let wide = to_wide_null(text);
                let byte_len = wide.len() * std::mem::size_of::<u16>();
                if EmptyClipboard().is_err() {
                    json!({"error": "clipboard_write_unknown"})
                } else {
                    match GlobalAlloc(GLOBAL_ALLOC_FLAGS(GHND.0), byte_len) {
                        Ok(mem) => {
                            let ptr = GlobalLock(mem);
                            if ptr.is_null() {
                                let _ = GlobalFree(mem);
                                json!({"error": "clipboard_write_unknown"})
                            } else {
                                std::ptr::copy_nonoverlapping(
                                    wide.as_ptr(),
                                    ptr.cast::<u16>(),
                                    wide.len(),
                                );
                                let _ = GlobalUnlock(mem);
                                if SetClipboardData(CF_UNICODETEXT.0 as u32, HANDLE(mem.0)).is_ok()
                                {
                                    json!({"delivered": true})
                                } else {
                                    let _ = GlobalFree(mem);
                                    json!({"error": "clipboard_write_unknown"})
                                }
                            }
                        }
                        Err(_) => json!({"error": "clipboard_write_unknown"}),
                    }
                }
            }
        } else {
            let revision = GetClipboardSequenceNumber() as i64;
            let offset = request["offset"].as_u64().unwrap_or(0) as usize;
            if offset > 0 && request["revision"].as_i64() != Some(revision) {
                json!({"error": "clipboard_changed"})
            } else {
                match GetClipboardData(CF_UNICODETEXT.0 as u32) {
                    Ok(handle) if !handle.0.is_null() => {
                        let mem = HGLOBAL(handle.0);
                        let ptr = GlobalLock(mem).cast::<u16>();
                        if ptr.is_null() {
                            json!({"error": "clipboard_no_plain_text"})
                        } else {
                            let mut len = 0usize;
                            while *ptr.add(len) != 0 {
                                len += 1;
                                if len > 1_048_576 {
                                    break;
                                }
                            }
                            let text =
                                String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
                            let _ = GlobalUnlock(mem);
                            if GetClipboardSequenceNumber() as i64 != revision {
                                json!({"error": "clipboard_changed"})
                            } else {
                                utf16_clipboard_page(&text, offset, revision)
                                    .unwrap_or_else(|e| json!({"error": e.to_string()}))
                            }
                        }
                    }
                    _ => json!({"error": "clipboard_no_plain_text"}),
                }
            }
        };
        let _ = CloseClipboard();
        result
    }
}
