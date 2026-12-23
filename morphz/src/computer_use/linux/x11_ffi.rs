//! Runtime `dlopen` bindings for X11 (`libX11.so.6`) and optional extensions
//! (`libXtst.so.6`, `libXrandr.so.2`, `libXfixes.so.3`, `libXss.so.1`).
//!
//! Dynamic loading avoids any compile-time C header requirement (`libx11-dev`,
//! etc.) and lets headless Linux servers run `morphz` / `morphz-edge` without
//! failing at process startup when display libraries are absent.
#![allow(non_camel_case_types, non_snake_case, dead_code)]

use std::ffi::{c_char, c_int, c_long, c_uchar, c_uint, c_ulong, c_void, CStr, CString};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;

pub(super) type Display = c_void;
#[allow(clippy::upper_case_acronyms)]
pub(super) type XID = c_ulong;
pub(super) type Window = XID;
pub(super) type Drawable = XID;
pub(super) type Atom = c_ulong;
pub(super) type Time = c_ulong;
pub(super) type KeySym = c_ulong;
pub(super) type KeyCode = c_uchar;
pub(super) type Bool = c_int;
pub(super) type Status = c_int;
pub(super) type XserverRegion = XID;

pub(super) const NONE: c_ulong = 0;
pub(super) const ANY_PROPERTY_TYPE: Atom = 0;
pub(super) const PROP_MODE_REPLACE: c_int = 0;
pub(super) const PROP_MODE_APPEND: c_int = 2;
pub(super) const CURRENT_TIME: Time = 0;
pub(super) const Z_PIXMAP: c_int = 2;
pub(super) const ALL_PLANES: c_ulong = !0;
pub(super) const IS_VIEWABLE: c_int = 2;
pub(super) const CLIENT_MESSAGE: c_int = 33;
pub(super) const SELECTION_REQUEST: c_int = 30;
pub(super) const SELECTION_NOTIFY: c_int = 31;
pub(super) const SELECTION_CLEAR: c_int = 29;
pub(super) const PROPERTY_NOTIFY: c_int = 28;
pub(super) const PROPERTY_NEW_VALUE: c_int = 0;
pub(super) const PROPERTY_DELETE: c_int = 1;
pub(super) const PROPERTY_CHANGE_MASK: c_long = 1 << 22;
pub(super) const SUBSTRUCTURE_REDIRECT_MASK: c_long = 1 << 20;
pub(super) const SUBSTRUCTURE_NOTIFY_MASK: c_long = 1 << 19;
pub(super) const CW_OVERRIDE_REDIRECT: c_ulong = 1 << 9;
pub(super) const CW_BACK_PIXEL: c_ulong = 1 << 1;
pub(super) const CW_EVENT_MASK: c_ulong = 1 << 11;
pub(super) const INPUT_OUTPUT: c_uint = 1;
pub(super) const COPY_FROM_PARENT: c_int = 0;
pub(super) const QUEUED_ALREADY: c_int = 0;
pub(super) const SHAPE_INPUT: c_int = 2;
pub(super) const MSB_FIRST: c_int = 1;
pub(super) const GRAB_MODE_SYNC: c_int = 0;
pub(super) const X_NO_OP: c_int = 0;
pub(super) const X_CLIENT_MESSAGE_EVENT_DATA_BYTES: usize = 20;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(super) struct XWindowAttributes {
    pub x: c_int,
    pub y: c_int,
    pub width: c_int,
    pub height: c_int,
    pub border_width: c_int,
    pub depth: c_int,
    pub visual: *mut c_void,
    pub root: Window,
    pub class: c_int,
    pub bit_gravity: c_int,
    pub win_gravity: c_int,
    pub backing_store: c_int,
    pub backing_planes: c_ulong,
    pub backing_pixel: c_ulong,
    pub save_under: Bool,
    pub colormap: c_ulong,
    pub map_installed: Bool,
    pub map_state: c_int,
    pub all_event_masks: c_long,
    pub your_event_mask: c_long,
    pub do_not_propagate_mask: c_long,
    pub override_redirect: Bool,
    pub screen: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(super) struct XSetWindowAttributes {
    pub background_pixmap: c_ulong,
    pub background_pixel: c_ulong,
    pub border_pixmap: c_ulong,
    pub border_pixel: c_ulong,
    pub bit_gravity: c_int,
    pub win_gravity: c_int,
    pub backing_store: c_int,
    pub backing_planes: c_ulong,
    pub backing_pixel: c_ulong,
    pub save_under: Bool,
    pub event_mask: c_long,
    pub do_not_propagate_mask: c_long,
    pub override_redirect: Bool,
    pub colormap: c_ulong,
    pub cursor: c_ulong,
}

#[repr(C)]
pub(super) struct XImageFuncs {
    pub create_image: *const c_void,
    pub destroy_image: Option<unsafe extern "C" fn(*mut XImage) -> c_int>,
    pub get_pixel: *const c_void,
    pub put_pixel: *const c_void,
    pub sub_image: *const c_void,
    pub add_pixel: *const c_void,
}

#[repr(C)]
pub(super) struct XImage {
    pub width: c_int,
    pub height: c_int,
    pub xoffset: c_int,
    pub format: c_int,
    pub data: *mut c_char,
    pub byte_order: c_int,
    pub bitmap_unit: c_int,
    pub bitmap_bit_order: c_int,
    pub bitmap_pad: c_int,
    pub depth: c_int,
    pub bytes_per_line: c_int,
    pub bits_per_pixel: c_int,
    pub red_mask: c_ulong,
    pub green_mask: c_ulong,
    pub blue_mask: c_ulong,
    pub obdata: *mut c_char,
    pub f: XImageFuncs,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct XErrorEvent {
    pub type_: c_int,
    pub display: *mut Display,
    pub resourceid: XID,
    pub serial: c_ulong,
    pub error_code: c_uchar,
    pub request_code: c_uchar,
    pub minor_code: c_uchar,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct XClientMessageEvent {
    pub type_: c_int,
    pub serial: c_ulong,
    pub send_event: Bool,
    pub display: *mut Display,
    pub window: Window,
    pub message_type: Atom,
    pub format: c_int,
    pub data: [c_long; 5],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct XSelectionRequestEvent {
    pub type_: c_int,
    pub serial: c_ulong,
    pub send_event: Bool,
    pub display: *mut Display,
    pub owner: Window,
    pub requestor: Window,
    pub selection: Atom,
    pub target: Atom,
    pub property: Atom,
    pub time: Time,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct XSelectionEvent {
    pub type_: c_int,
    pub serial: c_ulong,
    pub send_event: Bool,
    pub display: *mut Display,
    pub requestor: Window,
    pub selection: Atom,
    pub target: Atom,
    pub property: Atom,
    pub time: Time,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct XPropertyEvent {
    pub type_: c_int,
    pub serial: c_ulong,
    pub send_event: Bool,
    pub display: *mut Display,
    pub window: Window,
    pub atom: Atom,
    pub time: Time,
    pub state: c_int,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) union XEvent {
    pub type_: c_int,
    pub xclient: XClientMessageEvent,
    pub xselectionrequest: XSelectionRequestEvent,
    pub xselection: XSelectionEvent,
    pub xproperty: XPropertyEvent,
    pub pad: [c_long; 24],
}

#[repr(C)]
pub(super) struct XRRMonitorInfo {
    pub name: Atom,
    pub primary: Bool,
    pub automatic: Bool,
    pub noutput: c_int,
    pub x: c_int,
    pub y: c_int,
    pub width: c_int,
    pub height: c_int,
    pub mwidth: c_int,
    pub mheight: c_int,
    pub outputs: *mut XID,
}

#[repr(C)]
pub(super) struct XScreenSaverInfo {
    pub window: Window,
    pub state: c_int,
    pub kind: c_int,
    pub til_or_since: c_ulong,
    pub idle: c_ulong,
    pub event_mask: c_ulong,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(super) struct XRectangle {
    pub x: i16,
    pub y: i16,
    pub width: u16,
    pub height: u16,
}

type XErrorHandler = Option<unsafe extern "C" fn(*mut Display, *mut XErrorEvent) -> c_int>;

static LAST_X11_ERROR: AtomicU8 = AtomicU8::new(0);

unsafe extern "C" fn morphz_x11_error_handler(
    _display: *mut Display,
    event: *mut XErrorEvent,
) -> c_int {
    if !event.is_null() {
        LAST_X11_ERROR.store((*event).error_code, Ordering::Release);
    }
    0
}

pub(super) fn clear_x11_error() {
    LAST_X11_ERROR.store(0, Ordering::Release);
}

pub(super) fn take_x11_error() -> u8 {
    LAST_X11_ERROR.swap(0, Ordering::AcqRel)
}

unsafe fn open_lib(names: &[&str]) -> *mut c_void {
    for name in names {
        if let Ok(c_name) = CString::new(*name) {
            let handle = libc::dlopen(c_name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            if !handle.is_null() {
                return handle;
            }
        }
    }
    std::ptr::null_mut()
}

unsafe fn sym<T: Copy>(handle: *mut c_void, name: &str) -> Option<T> {
    if handle.is_null() {
        return None;
    }
    let c_name = CString::new(name).ok()?;
    let ptr = libc::dlsym(handle, c_name.as_ptr());
    if ptr.is_null() {
        return None;
    }
    Some(std::mem::transmute_copy::<*mut c_void, T>(&ptr))
}

pub(super) struct X11Libs {
    pub x_open_display: unsafe extern "C" fn(*const c_char) -> *mut Display,
    pub x_close_display: unsafe extern "C" fn(*mut Display) -> c_int,
    pub x_default_screen: unsafe extern "C" fn(*mut Display) -> c_int,
    pub x_root_window: unsafe extern "C" fn(*mut Display, c_int) -> Window,
    pub x_display_width: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
    pub x_display_height: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
    pub x_intern_atom: unsafe extern "C" fn(*mut Display, *const c_char, Bool) -> Atom,
    pub x_get_window_property: unsafe extern "C" fn(
        *mut Display,
        Window,
        Atom,
        c_long,
        c_long,
        Bool,
        Atom,
        *mut Atom,
        *mut c_int,
        *mut c_ulong,
        *mut c_ulong,
        *mut *mut c_uchar,
    ) -> c_int,
    pub x_change_property: unsafe extern "C" fn(
        *mut Display,
        Window,
        Atom,
        Atom,
        c_int,
        c_int,
        *const c_uchar,
        c_int,
    ) -> c_int,
    pub x_delete_property: unsafe extern "C" fn(*mut Display, Window, Atom) -> c_int,
    pub x_free: unsafe extern "C" fn(*mut c_void) -> c_int,
    pub x_get_window_attributes:
        unsafe extern "C" fn(*mut Display, Window, *mut XWindowAttributes) -> Status,
    pub x_translate_coordinates: unsafe extern "C" fn(
        *mut Display,
        Window,
        Window,
        c_int,
        c_int,
        *mut c_int,
        *mut c_int,
        *mut Window,
    ) -> Bool,
    pub x_get_image: unsafe extern "C" fn(
        *mut Display,
        Drawable,
        c_int,
        c_int,
        c_uint,
        c_uint,
        c_ulong,
        c_int,
    ) -> *mut XImage,
    pub x_destroy_image: Option<unsafe extern "C" fn(*mut XImage) -> c_int>,
    pub x_create_window: unsafe extern "C" fn(
        *mut Display,
        Window,
        c_int,
        c_int,
        c_uint,
        c_uint,
        c_uint,
        c_int,
        c_uint,
        *mut c_void,
        c_ulong,
        *mut XSetWindowAttributes,
    ) -> Window,
    pub x_destroy_window: unsafe extern "C" fn(*mut Display, Window) -> c_int,
    pub x_map_raised: unsafe extern "C" fn(*mut Display, Window) -> c_int,
    pub x_unmap_window: unsafe extern "C" fn(*mut Display, Window) -> c_int,
    pub x_move_resize_window:
        unsafe extern "C" fn(*mut Display, Window, c_int, c_int, c_uint, c_uint) -> c_int,
    pub x_move_window: unsafe extern "C" fn(*mut Display, Window, c_int, c_int) -> c_int,
    pub x_resize_window: unsafe extern "C" fn(*mut Display, Window, c_uint, c_uint) -> c_int,
    pub x_raise_window: unsafe extern "C" fn(*mut Display, Window) -> c_int,
    pub x_iconify_window: unsafe extern "C" fn(*mut Display, Window, c_int) -> Status,
    pub x_send_event:
        unsafe extern "C" fn(*mut Display, Window, Bool, c_long, *mut XEvent) -> Status,
    pub x_sync: unsafe extern "C" fn(*mut Display, Bool) -> c_int,
    pub x_flush: unsafe extern "C" fn(*mut Display) -> c_int,
    pub x_set_error_handler: unsafe extern "C" fn(XErrorHandler) -> XErrorHandler,
    pub x_events_queued: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
    pub x_next_event: unsafe extern "C" fn(*mut Display, *mut XEvent) -> c_int,
    pub x_set_selection_owner: unsafe extern "C" fn(*mut Display, Atom, Window, Time) -> c_int,
    pub x_get_selection_owner: unsafe extern "C" fn(*mut Display, Atom) -> Window,
    pub x_convert_selection:
        unsafe extern "C" fn(*mut Display, Atom, Atom, Atom, Window, Time) -> c_int,
    pub x_display_keycodes: unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int) -> c_int,
    pub x_keysym_to_keycode: unsafe extern "C" fn(*mut Display, KeySym) -> KeyCode,
    pub x_get_keyboard_mapping:
        unsafe extern "C" fn(*mut Display, KeyCode, c_int, *mut c_int) -> *mut KeySym,
    pub x_change_keyboard_mapping:
        unsafe extern "C" fn(*mut Display, c_int, c_int, *const KeySym, c_int) -> c_int,
    pub x_keycode_to_keysym: unsafe extern "C" fn(*mut Display, KeyCode, c_int) -> KeySym,

    // Optional libXtst.so.6
    pub xtest_fake_key_event:
        Option<unsafe extern "C" fn(*mut Display, c_uint, Bool, c_ulong) -> c_int>,
    pub xtest_fake_button_event:
        Option<unsafe extern "C" fn(*mut Display, c_uint, Bool, c_ulong) -> c_int>,
    pub xtest_fake_motion_event:
        Option<unsafe extern "C" fn(*mut Display, c_int, c_int, c_int, c_ulong) -> c_int>,

    // Optional libXrandr.so.2
    pub xrr_get_monitors:
        Option<unsafe extern "C" fn(*mut Display, Window, Bool, *mut c_int) -> *mut XRRMonitorInfo>,
    pub xrr_free_monitors: Option<unsafe extern "C" fn(*mut XRRMonitorInfo)>,

    // Optional libXfixes.so.3
    pub xfixes_create_region:
        Option<unsafe extern "C" fn(*mut Display, *const XRectangle, c_int) -> XserverRegion>,
    pub xfixes_destroy_region: Option<unsafe extern "C" fn(*mut Display, XserverRegion)>,
    pub xfixes_set_window_shape_region:
        Option<unsafe extern "C" fn(*mut Display, Window, c_int, c_int, c_int, XserverRegion)>,

    // Optional libXss.so.1
    pub xss_alloc_info: Option<unsafe extern "C" fn() -> *mut XScreenSaverInfo>,
    pub xss_query_info:
        Option<unsafe extern "C" fn(*mut Display, Drawable, *mut XScreenSaverInfo) -> Status>,
}

unsafe impl Send for X11Libs {}
unsafe impl Sync for X11Libs {}

impl X11Libs {
    fn load() -> Option<Self> {
        unsafe {
            let x11 = open_lib(&["libX11.so.6", "libX11.so"]);
            if x11.is_null() {
                return None;
            }
            let x_set_error_handler: unsafe extern "C" fn(XErrorHandler) -> XErrorHandler =
                sym(x11, "XSetErrorHandler")?;
            let x_init_threads: Option<unsafe extern "C" fn() -> Status> = sym(x11, "XInitThreads");
            if let Some(init) = x_init_threads {
                let _ = init();
            }
            let _ = x_set_error_handler(Some(morphz_x11_error_handler));

            let xtst = open_lib(&["libXtst.so.6", "libXtst.so"]);
            let xrandr = open_lib(&["libXrandr.so.2", "libXrandr.so"]);
            let xfixes = open_lib(&["libXfixes.so.3", "libXfixes.so"]);
            let xss = open_lib(&["libXss.so.1", "libXss.so"]);

            Some(Self {
                x_open_display: sym(x11, "XOpenDisplay")?,
                x_close_display: sym(x11, "XCloseDisplay")?,
                x_default_screen: sym(x11, "XDefaultScreen")?,
                x_root_window: sym(x11, "XRootWindow")?,
                x_display_width: sym(x11, "XDisplayWidth")?,
                x_display_height: sym(x11, "XDisplayHeight")?,
                x_intern_atom: sym(x11, "XInternAtom")?,
                x_get_window_property: sym(x11, "XGetWindowProperty")?,
                x_change_property: sym(x11, "XChangeProperty")?,
                x_delete_property: sym(x11, "XDeleteProperty")?,
                x_free: sym(x11, "XFree")?,
                x_get_window_attributes: sym(x11, "XGetWindowAttributes")?,
                x_translate_coordinates: sym(x11, "XTranslateCoordinates")?,
                x_get_image: sym(x11, "XGetImage")?,
                x_destroy_image: sym(x11, "XDestroyImage"),
                x_create_window: sym(x11, "XCreateWindow")?,
                x_destroy_window: sym(x11, "XDestroyWindow")?,
                x_map_raised: sym(x11, "XMapRaised")?,
                x_unmap_window: sym(x11, "XUnmapWindow")?,
                x_move_resize_window: sym(x11, "XMoveResizeWindow")?,
                x_move_window: sym(x11, "XMoveWindow")?,
                x_resize_window: sym(x11, "XResizeWindow")?,
                x_raise_window: sym(x11, "XRaiseWindow")?,
                x_iconify_window: sym(x11, "XIconifyWindow")?,
                x_send_event: sym(x11, "XSendEvent")?,
                x_sync: sym(x11, "XSync")?,
                x_flush: sym(x11, "XFlush")?,
                x_set_error_handler,
                x_events_queued: sym(x11, "XEventsQueued")?,
                x_next_event: sym(x11, "XNextEvent")?,
                x_set_selection_owner: sym(x11, "XSetSelectionOwner")?,
                x_get_selection_owner: sym(x11, "XGetSelectionOwner")?,
                x_convert_selection: sym(x11, "XConvertSelection")?,
                x_display_keycodes: sym(x11, "XDisplayKeycodes")?,
                x_keysym_to_keycode: sym(x11, "XKeysymToKeycode")?,
                x_get_keyboard_mapping: sym(x11, "XGetKeyboardMapping")?,
                x_change_keyboard_mapping: sym(x11, "XChangeKeyboardMapping")?,
                x_keycode_to_keysym: sym(x11, "XKeycodeToKeysym")?,

                xtest_fake_key_event: sym(xtst, "XTestFakeKeyEvent"),
                xtest_fake_button_event: sym(xtst, "XTestFakeButtonEvent"),
                xtest_fake_motion_event: sym(xtst, "XTestFakeMotionEvent"),

                xrr_get_monitors: sym(xrandr, "XRRGetMonitors"),
                xrr_free_monitors: sym(xrandr, "XRRFreeMonitors"),

                xfixes_create_region: sym(xfixes, "XFixesCreateRegion"),
                xfixes_destroy_region: sym(xfixes, "XFixesDestroyRegion"),
                xfixes_set_window_shape_region: sym(xfixes, "XFixesSetWindowShapeRegion"),

                xss_alloc_info: sym(xss, "XScreenSaverAllocInfo"),
                xss_query_info: sym(xss, "XScreenSaverQueryInfo"),
            })
        }
    }

    pub(super) fn get() -> Option<&'static Self> {
        static LIBS: OnceLock<Option<X11Libs>> = OnceLock::new();
        LIBS.get_or_init(Self::load).as_ref()
    }

    pub(super) fn has_xtest(&self) -> bool {
        self.xtest_fake_key_event.is_some()
            && self.xtest_fake_button_event.is_some()
            && self.xtest_fake_motion_event.is_some()
    }

    pub(super) unsafe fn destroy_ximage(&self, img: *mut XImage) {
        if img.is_null() {
            return;
        }
        if let Some(f) = self.x_destroy_image {
            let _ = f(img);
        } else if let Some(f) = (*img).f.destroy_image {
            let _ = f(img);
        }
    }
}

pub(super) fn has_x11_runtime() -> bool {
    let has_display = std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty());
    has_display && X11Libs::get().is_some()
}

pub(super) fn cstr_lossy(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
}
