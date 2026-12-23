//! Lazy, non-activating, click-through topmost border overlays indicating
//! which windows are currently controlled by Morphz on Windows.
use super::win32::to_wide_null;
use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{self, Sender};
use std::thread;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, FrameRect, GetStockObject,
    InvalidateRect, HBRUSH, HDC, HGDIOBJ, NULL_BRUSH, PAINTSTRUCT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetMessageW,
    GetWindowLongPtrW, PostMessageW, RegisterClassW, SetLayeredWindowAttributes, SetWindowLongPtrW,
    SetWindowPos, ShowWindow, TranslateMessage, GWLP_USERDATA, HWND_MESSAGE, HWND_TOPMOST,
    LWA_COLORKEY, MSG, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WM_PAINT, WM_USER, WNDCLASSW,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

const BORDER_PX: i32 = 3;
const MAX_OVERLAY_WINDOWS: usize = 32;
const WM_UPDATE_OVERLAY: u32 = WM_USER + 42;
const KEY_COLOR: COLORREF = COLORREF(0x00FF_00FF); // magenta chroma key
const AGENT_COLOR: COLORREF = COLORREF(0x00C9_4E7C); // purple (BGR)
const HUMAN_COLOR: COLORREF = COLORREF(0x00EB_8625); // blue (BGR)

#[derive(Debug, Clone)]
enum OverlayCommand {
    Show {
        key: String,
        bounds: [i32; 4],
        human: bool,
    },
    Hide {
        key: String,
    },
    HideAll,
    Stop,
}

unsafe extern "system" fn msg_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

unsafe extern "system" fn overlay_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc: HDC = BeginPaint(hwnd, &mut ps);
            let mut rect = RECT::default();
            let _ = GetClientRect(hwnd, &mut rect);
            let key_brush = CreateSolidBrush(KEY_COLOR);
            let _ = FillRect(hdc, &rect, key_brush);
            let _ = DeleteObject(HGDIOBJ(key_brush.0));

            let stored = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as u32;
            let color = if stored == 0 {
                AGENT_COLOR
            } else {
                COLORREF(stored)
            };
            let border_brush = CreateSolidBrush(color);
            for inset in 0..BORDER_PX {
                let r = RECT {
                    left: rect.left + inset,
                    top: rect.top + inset,
                    right: rect.right - inset,
                    bottom: rect.bottom - inset,
                };
                let _ = FrameRect(hdc, &r, border_brush);
            }
            let _ = DeleteObject(HGDIOBJ(border_brush.0));
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

struct OverlayWorker {
    tx: Sender<OverlayCommand>,
    dispatch_hwnd: usize,
}

pub(super) struct OverlayController {
    worker: Option<OverlayWorker>,
    disabled: bool,
}

impl OverlayController {
    pub(super) fn new() -> Self {
        Self {
            worker: None,
            disabled: false,
        }
    }

    fn ensure_worker(&mut self) -> Option<&OverlayWorker> {
        if self.disabled {
            return None;
        }
        if self.worker.is_none() {
            let (tx, rx) = mpsc::channel::<OverlayCommand>();
            let (ready_tx, ready_rx) = mpsc::channel::<usize>();
            let spawned = thread::Builder::new()
                .name("morphz-cu-overlay".into())
                .spawn(move || unsafe {
                    let class_name = to_wide_null("MorphzComputerOverlay");
                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(overlay_wnd_proc),
                        lpszClassName: PCWSTR(class_name.as_ptr()),
                        hbrBackground: HBRUSH(GetStockObject(NULL_BRUSH).0),
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&wc);
                    let msg_class = to_wide_null("MorphzComputerOverlayMsg");
                    let msg_wc = WNDCLASSW {
                        lpfnWndProc: Some(msg_wnd_proc),
                        lpszClassName: PCWSTR(msg_class.as_ptr()),
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&msg_wc);
                    let Ok(dispatch_hwnd) = CreateWindowExW(
                        Default::default(),
                        PCWSTR(msg_class.as_ptr()),
                        PCWSTR(msg_class.as_ptr()),
                        Default::default(),
                        0,
                        0,
                        0,
                        0,
                        HWND_MESSAGE,
                        None,
                        None,
                        None,
                    ) else {
                        let _ = ready_tx.send(0);
                        return;
                    };
                    let _ = ready_tx.send(dispatch_hwnd.0 as usize);

                    let ex_style = WS_EX_LAYERED
                        | WS_EX_TRANSPARENT
                        | WS_EX_TOPMOST
                        | WS_EX_TOOLWINDOW
                        | WS_EX_NOACTIVATE;
                    let mut windows: HashMap<String, HWND> = HashMap::new();
                    let mut order: VecDeque<String> = VecDeque::new();
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                        if msg.message == WM_UPDATE_OVERLAY {
                            while let Ok(cmd) = rx.try_recv() {
                                match cmd {
                                    OverlayCommand::Show { key, bounds, human } => {
                                        let hwnd = if let Some(&existing) = windows.get(&key) {
                                            existing
                                        } else {
                                            while windows.len() >= MAX_OVERLAY_WINDOWS {
                                                let Some(oldest) = order.pop_front() else {
                                                    break;
                                                };
                                                if let Some(old_hwnd) = windows.remove(&oldest) {
                                                    let _ = DestroyWindow(old_hwnd);
                                                }
                                            }
                                            let Ok(created) = CreateWindowExW(
                                                ex_style,
                                                PCWSTR(class_name.as_ptr()),
                                                PCWSTR(class_name.as_ptr()),
                                                WS_POPUP,
                                                0,
                                                0,
                                                1,
                                                1,
                                                HWND::default(),
                                                None,
                                                None,
                                                None,
                                            ) else {
                                                continue;
                                            };
                                            let _ = SetLayeredWindowAttributes(
                                                created,
                                                KEY_COLOR,
                                                255,
                                                LWA_COLORKEY,
                                            );
                                            windows.insert(key.clone(), created);
                                            order.push_back(key);
                                            created
                                        };
                                        let color =
                                            if human { HUMAN_COLOR.0 } else { AGENT_COLOR.0 };
                                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, color as isize);
                                        let _ = SetWindowPos(
                                            hwnd,
                                            HWND_TOPMOST,
                                            bounds[0],
                                            bounds[1],
                                            bounds[2].max(1),
                                            bounds[3].max(1),
                                            SWP_NOACTIVATE | SWP_SHOWWINDOW,
                                        );
                                        let _ = InvalidateRect(hwnd, None, true);
                                    }
                                    OverlayCommand::Hide { key } => {
                                        if let Some(hwnd) = windows.remove(&key) {
                                            let _ = ShowWindow(hwnd, SW_HIDE);
                                            let _ = DestroyWindow(hwnd);
                                        }
                                        order.retain(|k| k != &key);
                                    }
                                    OverlayCommand::HideAll => {
                                        for (_, hwnd) in windows.drain() {
                                            let _ = ShowWindow(hwnd, SW_HIDE);
                                            let _ = DestroyWindow(hwnd);
                                        }
                                        order.clear();
                                    }
                                    OverlayCommand::Stop => {
                                        for (_, hwnd) in windows.drain() {
                                            let _ = DestroyWindow(hwnd);
                                        }
                                        let _ = DestroyWindow(dispatch_hwnd);
                                        return;
                                    }
                                }
                            }
                            continue;
                        }
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                    for (_, hwnd) in windows.drain() {
                        let _ = DestroyWindow(hwnd);
                    }
                    let _ = DestroyWindow(dispatch_hwnd);
                });
            if spawned.is_err() {
                self.disabled = true;
                return None;
            }
            let dispatch_hwnd = ready_rx.recv().unwrap_or(0);
            if dispatch_hwnd == 0 {
                self.disabled = true;
                return None;
            }
            self.worker = Some(OverlayWorker { tx, dispatch_hwnd });
        }
        self.worker.as_ref()
    }

    fn post_cmd(worker: &OverlayWorker, cmd: OverlayCommand) {
        let _ = worker.tx.send(cmd);
        unsafe {
            let _ = PostMessageW(
                HWND(worker.dispatch_hwnd as *mut core::ffi::c_void),
                WM_UPDATE_OVERLAY,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }

    pub(super) fn show(&mut self, window_key: &str, bounds: [i32; 4], human: bool) {
        if let Some(worker) = self.ensure_worker() {
            Self::post_cmd(
                worker,
                OverlayCommand::Show {
                    key: window_key.to_owned(),
                    bounds,
                    human,
                },
            );
        }
    }

    pub(super) fn hide(&mut self, window_key: &str) {
        if let Some(worker) = &self.worker {
            Self::post_cmd(
                worker,
                OverlayCommand::Hide {
                    key: window_key.to_owned(),
                },
            );
        }
    }

    pub(super) fn hide_all(&mut self) {
        if let Some(worker) = &self.worker {
            Self::post_cmd(worker, OverlayCommand::HideAll);
        }
    }
}

impl Drop for OverlayController {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            Self::post_cmd(&worker, OverlayCommand::Stop);
        }
    }
}
