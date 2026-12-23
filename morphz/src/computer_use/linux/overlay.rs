//! Per-window click-through border overlays on X11 using 4 thin
//! `override_redirect` edge strips plus optional XFixes empty input shape.
use super::x11::X11Session;
use super::x11_ffi::{
    clear_x11_error, take_x11_error, Window, XSetWindowAttributes, COPY_FROM_PARENT, CW_BACK_PIXEL,
    CW_OVERRIDE_REDIRECT, INPUT_OUTPUT, SHAPE_INPUT,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::c_ulong;

const BORDER_PX: i32 = 3;
const MAX_OVERLAY_WINDOWS: usize = 32;
const AGENT_RGB: c_ulong = 0x7c_4e_c9; // purple (RGB)
const HUMAN_RGB: c_ulong = 0x25_86_eb; // blue (RGB)

struct BorderFrame {
    strips: [Window; 4], // top, bottom, left, right
    human: bool,
}

#[derive(Default)]
pub(super) struct OverlayController {
    windows: HashMap<String, BorderFrame>,
    order: VecDeque<String>,
}

impl OverlayController {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn all_xids(&self) -> HashSet<Window> {
        let mut set = HashSet::with_capacity(self.windows.len() * 4);
        for frame in self.windows.values() {
            for &xid in &frame.strips {
                set.insert(xid);
            }
        }
        set
    }

    fn create_strip(x11: &X11Session, color: c_ulong) -> Option<Window> {
        let mut attrs = XSetWindowAttributes {
            override_redirect: 1,
            background_pixel: color,
            ..Default::default()
        };
        clear_x11_error();
        let win = unsafe {
            (x11.libs.x_create_window)(
                x11.dpy,
                x11.root,
                0,
                0,
                1,
                1,
                0,
                COPY_FROM_PARENT,
                INPUT_OUTPUT,
                std::ptr::null_mut(),
                CW_OVERRIDE_REDIRECT | CW_BACK_PIXEL,
                &mut attrs,
            )
        };
        if win == 0 || take_x11_error() != 0 {
            return None;
        }
        if let (Some(create_region), Some(destroy_region), Some(set_shape)) = (
            x11.libs.xfixes_create_region,
            x11.libs.xfixes_destroy_region,
            x11.libs.xfixes_set_window_shape_region,
        ) {
            unsafe {
                let empty = create_region(x11.dpy, std::ptr::null(), 0);
                if empty != 0 {
                    set_shape(x11.dpy, win, SHAPE_INPUT, 0, 0, empty);
                    destroy_region(x11.dpy, empty);
                }
            }
        }
        Some(win)
    }

    fn destroy_frame(x11: &X11Session, frame: BorderFrame) {
        clear_x11_error();
        unsafe {
            for strip in frame.strips {
                let _ = (x11.libs.x_unmap_window)(x11.dpy, strip);
                let _ = (x11.libs.x_destroy_window)(x11.dpy, strip);
            }
            let _ = (x11.libs.x_flush)(x11.dpy);
        }
        let _ = take_x11_error();
    }

    pub(super) fn show(&mut self, x11: &mut X11Session, key: &str, bounds: [i32; 4], human: bool) {
        let color = if human { HUMAN_RGB } else { AGENT_RGB };
        let needs_recreate = self
            .windows
            .get(key)
            .is_some_and(|frame| frame.human != human);
        if needs_recreate {
            if let Some(old) = self.windows.remove(key) {
                Self::destroy_frame(x11, old);
            }
            self.order.retain(|k| k != key);
        }
        if !self.windows.contains_key(key) {
            while self.windows.len() >= MAX_OVERLAY_WINDOWS {
                let Some(oldest) = self.order.pop_front() else {
                    break;
                };
                if let Some(old) = self.windows.remove(&oldest) {
                    Self::destroy_frame(x11, old);
                }
            }
            let mut strips = [0 as Window; 4];
            for slot in &mut strips {
                if let Some(w) = Self::create_strip(x11, color) {
                    *slot = w;
                } else {
                    for &created in &strips {
                        if created != 0 {
                            unsafe {
                                let _ = (x11.libs.x_destroy_window)(x11.dpy, created);
                            }
                        }
                    }
                    return;
                }
            }
            self.windows
                .insert(key.to_owned(), BorderFrame { strips, human });
            self.order.push_back(key.to_owned());
            x11.set_overlay_xids(self.all_xids());
        }

        let Some(frame) = self.windows.get(key) else {
            return;
        };
        let (x, y, w, h) = (
            bounds[0],
            bounds[1],
            bounds[2].max(BORDER_PX),
            bounds[3].max(BORDER_PX),
        );
        let rects = [
            (x, y, w as u32, BORDER_PX as u32),                 // top
            (x, y + h - BORDER_PX, w as u32, BORDER_PX as u32), // bottom
            (x, y, BORDER_PX as u32, h as u32),                 // left
            (x + w - BORDER_PX, y, BORDER_PX as u32, h as u32), // right
        ];
        clear_x11_error();
        unsafe {
            for (strip, (rx, ry, rw, rh)) in frame.strips.iter().zip(rects.iter()) {
                let _ = (x11.libs.x_move_resize_window)(x11.dpy, *strip, *rx, *ry, *rw, *rh);
                let _ = (x11.libs.x_map_raised)(x11.dpy, *strip);
            }
            let _ = (x11.libs.x_flush)(x11.dpy);
        }
        let _ = take_x11_error();
    }

    pub(super) fn hide(&mut self, x11: &mut X11Session, key: &str) {
        if let Some(frame) = self.windows.remove(key) {
            Self::destroy_frame(x11, frame);
            self.order.retain(|k| k != key);
            x11.set_overlay_xids(self.all_xids());
        }
    }

    pub(super) fn hide_all(&mut self, x11: &mut X11Session) {
        let frames: Vec<BorderFrame> = self.windows.drain().map(|(_, f)| f).collect();
        self.order.clear();
        for frame in frames {
            Self::destroy_frame(x11, frame);
        }
        x11.set_overlay_xids(HashSet::new());
    }
}
