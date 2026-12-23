//! Window pixel capture for Linux X11 using `XGetImage` (zero external tools)
//! with safe BadMatch handling, JPEG encoding, and raw-byte dedup caching.
use super::super::protocol::ximage_to_rgb8;
use super::x11::X11Session;
use super::x11_ffi::{clear_x11_error, take_x11_error, Window, ALL_PLANES, MSB_FIRST, Z_PIXMAP};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, RgbImage};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::c_uint;

const DEFAULT_MAX_SIDE: u32 = 1280;
const JPEG_QUALITY: u8 = 80;

#[derive(Clone)]
struct CachedFrame {
    preview_id: String,
    width: u32,
    height: u32,
    jpeg: Vec<u8>,
}

#[derive(Default)]
pub(super) struct FrameCache {
    frames: HashMap<(String, u32), CachedFrame>,
}

impl FrameCache {
    pub(super) fn remove_window(&mut self, window_key: &str) {
        self.frames.retain(|(k, _), _| k != window_key);
    }

    pub(super) fn clear(&mut self) {
        self.frames.clear();
    }
}

fn next_preview_id() -> String {
    let mut raw = [0u8; 16];
    let _ = getrandom::fill(&mut raw);
    format!("{:032x}", u128::from_be_bytes(raw))
}

fn capture_rgb_from_drawable(
    x11: &X11Session,
    drawable: Window,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Option<RgbImage> {
    if w <= 0 || h <= 0 || w > 8192 || h > 8192 {
        return None;
    }
    clear_x11_error();
    let img_ptr = unsafe {
        (x11.libs.x_get_image)(
            x11.dpy,
            drawable,
            x,
            y,
            w as c_uint,
            h as c_uint,
            ALL_PLANES,
            Z_PIXMAP,
        )
    };
    unsafe {
        let _ = (x11.libs.x_sync)(x11.dpy, 0);
    }
    if img_ptr.is_null() || take_x11_error() != 0 {
        if !img_ptr.is_null() {
            unsafe {
                x11.libs.destroy_ximage(img_ptr);
            }
        }
        return None;
    }
    let decoded = unsafe {
        let img = &*img_ptr;
        #[allow(clippy::unnecessary_cast)]
        let result =
            if !img.data.is_null() && img.width > 0 && img.height > 0 && img.bytes_per_line > 0 {
                let total_bytes = (img.height as usize).checked_mul(img.bytes_per_line as usize)?;
                let raw = std::slice::from_raw_parts(img.data.cast::<u8>(), total_bytes);
                ximage_to_rgb8(
                    raw,
                    img.width as usize,
                    img.height as usize,
                    img.bits_per_pixel as usize,
                    img.bytes_per_line as usize,
                    img.byte_order == MSB_FIRST,
                    img.red_mask as u64,
                    img.green_mask as u64,
                    img.blue_mask as u64,
                )
                .and_then(|rgb| RgbImage::from_raw(img.width as u32, img.height as u32, rgb))
            } else {
                None
            };
        x11.libs.destroy_ximage(img_ptr);
        result
    };
    decoded
}

pub(super) fn capture_window(
    x11: &X11Session,
    window_key: &str,
    win: Window,
    bounds: [i32; 4],
    max_side: u32,
    previous: Option<&str>,
    cache: &mut FrameCache,
) -> Value {
    let target_max = if max_side == 0 {
        DEFAULT_MAX_SIDE
    } else {
        max_side.clamp(120, 2560)
    };
    let mut img = capture_rgb_from_drawable(x11, win, 0, 0, bounds[2], bounds[3]);
    // If a partially off-screen window fails XGetImage with BadMatch, fall back
    // to root-window capture only when this window is foreground and unobscured.
    if img.is_none() && x11.is_foreground_window(win) {
        let root_w = unsafe { (x11.libs.x_display_width)(x11.dpy, x11.screen) };
        let root_h = unsafe { (x11.libs.x_display_height)(x11.dpy, x11.screen) };
        let cx = bounds[0].max(0);
        let cy = bounds[1].max(0);
        let cw = (bounds[0] + bounds[2]).min(root_w) - cx;
        let ch = (bounds[1] + bounds[3]).min(root_h) - cy;
        if cw > 0 && ch > 0 {
            img = capture_rgb_from_drawable(x11, x11.root, cx, cy, cw, ch);
        }
    }
    let Some(rgb) = img else {
        return json!({"error": "capture_failed"});
    };

    let (orig_w, orig_h) = (rgb.width(), rgb.height());
    let longest = orig_w.max(orig_h);
    let final_img = if longest > target_max {
        let scale = target_max as f64 / longest as f64;
        let nw = ((orig_w as f64 * scale).round() as u32).max(1);
        let nh = ((orig_h as f64 * scale).round() as u32).max(1);
        image::imageops::resize(&rgb, nw, nh, FilterType::Triangle)
    } else {
        rgb
    };

    let width = final_img.width();
    let height = final_img.height();
    let mut jpeg = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY);
    if encoder
        .encode(
            final_img.as_raw(),
            width,
            height,
            image::ExtendedColorType::Rgb8,
        )
        .is_err()
    {
        return json!({"error": "capture_encode_failed"});
    }

    let cache_key = (window_key.to_owned(), target_max);
    if let Some(prev_frame) = cache.frames.get(&cache_key) {
        if prev_frame.jpeg == jpeg && previous == Some(prev_frame.preview_id.as_str()) {
            return json!({
                "preview_id": prev_frame.preview_id,
                "unchanged": true,
                "width": prev_frame.width,
                "height": prev_frame.height,
            });
        }
    }
    let preview_id = next_preview_id();
    cache.frames.insert(
        cache_key,
        CachedFrame {
            preview_id: preview_id.clone(),
            width,
            height,
            jpeg: jpeg.clone(),
        },
    );
    json!({
        "width": width,
        "height": height,
        "jpeg": STANDARD.encode(&jpeg),
        "preview_id": preview_id,
    })
}
