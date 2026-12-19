//! Non-activating, click-through topmost border overlay indicating which
//! window is currently controlled by Morphz on Windows.
use super::win32::to_wide_null;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::thread;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    CreateSolidBrush, DeleteObject, FillRect, FrameRect, GetStockObject, HDC, HGDIOBJ, NULL_BRUSH,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
    PostMessageW, RegisterClassW, SetLayeredWindowAttributes, SetWindowPos, ShowWindow,
    TranslateMessage, HWND_TOPMOST, LWA_COLORKEY, MSG, SWP_NOACTIVATE, SWP_SHOWWINDOW,
    SW_HIDE, WNDCLASSW, WM_PAINT, WM_USER, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

const BORDER_PX: i32 = 3;
const WM_UPDATE_OVERLAY: u32 = WM_USER + 42;
const KEY_COLOR: COLORREF = COLORREF(0x00FF_00FF); // magenta chroma key
const AGENT_COLOR: COLORREF = COLORREF(0x00C9_4E7C); // purple (BGR)
const HUMAN_COLOR: COLORREF = COLORREF(0x00EB_8625); // blue (BGR)

#[derive(Debug, Clone)]
enum OverlayCommand {
    Show { bounds: [i32; 4], human: bool },
    Hide,
    Stop,
}

static CURRENT_COLOR: AtomicU32 = AtomicU32::new(AGENT_COLOR.0);

unsafe extern "system" fn overlay_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_PAINT => {
            let mut ps = windows::Win32::Graphics::Gdi::PAINTSTRUCT::default();
            let hdc: HDC = windows::Win32::Graphics::Gdi::BeginPaint(hwnd, &mut ps);
            let mut rect = RECT::default();
            let _ = windows::Win32::UI::WindowsAndMessaging::GetClientRect(hwnd, &mut rect);
            let key_brush = CreateSolidBrush(KEY_COLOR);
            let _ = FillRect(hdc, &rect, key_brush);
            let _ = DeleteObject(HGDIOBJ(key_brush.0));

            let border_brush = CreateSolidBrush(COLORREF(CURRENT_COLOR.load(Ordering::Relaxed)));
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
            let _ = windows::Win32::Graphics::Gdi::EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

pub(super) struct OverlayController {
    tx: Option<Sender<OverlayCommand>>,
    hwnd: usize,
}

impl OverlayController {
    pub(super) fn new() -> Self {
        let (tx, rx) = mpsc::channel::<OverlayCommand>();
        let (ready_tx, ready_rx) = mpsc::channel::<usize>();
        thread::Builder::new()
            .name("morphz-cu-overlay".into())
            .spawn(move || unsafe {
                let class_name = to_wide_null("MorphzComputerOverlay");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(overlay_wnd_proc),
                    lpszClassName: PCWSTR(class_name.as_ptr()),
                    hbrBackground: windows::Win32::Graphics::Gdi::HBRUSH(
                        GetStockObject(NULL_BRUSH).0,
                    ),
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);
                let ex_style = WS_EX_LAYERED
                    | WS_EX_TRANSPARENT
                    | WS_EX_TOPMOST
                    | WS_EX_TOOLWINDOW
                    | WS_EX_NOACTIVATE;
                let Ok(hwnd) = CreateWindowExW(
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
                    let _ = ready_tx.send(0);
                    return;
                };
                let _ = SetLayeredWindowAttributes(hwnd, KEY_COLOR, 255, LWA_COLORKEY);
                let _ = ready_tx.send(hwnd.0 as usize);

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                    if msg.message == WM_UPDATE_OVERLAY {
                        while let Ok(cmd) = rx.try_recv() {
                            match cmd {
                                OverlayCommand::Show { bounds, human } => {
                                    CURRENT_COLOR.store(
                                        if human { HUMAN_COLOR.0 } else { AGENT_COLOR.0 },
                                        Ordering::Relaxed,
                                    );
                                    let _ = SetWindowPos(
                                        hwnd,
                                        HWND_TOPMOST,
                                        bounds[0],
                                        bounds[1],
                                        bounds[2].max(1),
                                        bounds[3].max(1),
                                        SWP_NOACTIVATE | SWP_SHOWWINDOW,
                                    );
                                    let _ = windows::Win32::Graphics::Gdi::InvalidateRect(
                                        hwnd, None, true,
                                    );
                                }
                                OverlayCommand::Hide => {
                                    let _ = ShowWindow(hwnd, SW_HIDE);
                                }
                                OverlayCommand::Stop => {
                                    let _ = DestroyWindow(hwnd);
                                    return;
                                }
                            }
                        }
                        continue;
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            })
            .ok();
        let hwnd = ready_rx.recv().unwrap_or(0);
        Self {
            tx: (hwnd != 0).then_some(tx),
            hwnd,
        }
    }

    pub(super) fn show(&self, bounds: [i32; 4], human: bool) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(OverlayCommand::Show { bounds, human });
            unsafe {
                let _ = PostMessageW(
                    HWND(self.hwnd as *mut core::ffi::c_void),
                    WM_UPDATE_OVERLAY,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }

    pub(super) fn hide(&self) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(OverlayCommand::Hide);
            unsafe {
                let _ = PostMessageW(
                    HWND(self.hwnd as *mut core::ffi::c_void),
                    WM_UPDATE_OVERLAY,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}

impl Drop for OverlayController {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(OverlayCommand::Stop);
            unsafe {
                let _ = PostMessageW(
                    HWND(self.hwnd as *mut core::ffi::c_void),
                    WM_UPDATE_OVERLAY,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}
