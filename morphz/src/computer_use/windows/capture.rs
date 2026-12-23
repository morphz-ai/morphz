//! Window pixel capture for Windows using PrintWindow(PW_RENDERFULLCONTENT)
//! with safe cropping to DWM extended frame bounds and raw-JPEG dedup caching.
use super::win32;
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, RgbImage};
use serde_json::{json, Value};
use std::collections::HashMap;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, GetWindowDC,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::PW_RENDERFULLCONTENT;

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

fn bgra_buffer_is_blank(pixels: &[u8]) -> bool {
    pixels
        .chunks_exact(4)
        .take(1024)
        .all(|px| px[0] == 0 && px[1] == 0 && px[2] == 0)
        && pixels
            .chunks_exact(4)
            .step_by(64)
            .all(|px| px[0] == 0 && px[1] == 0 && px[2] == 0)
}

fn capture_bgra(hwnd: HWND, raw_w: i32, raw_h: i32) -> Option<Vec<u8>> {
    if raw_w <= 0 || raw_h <= 0 || raw_w > 8192 || raw_h > 8192 {
        return None;
    }
    unsafe {
        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            return None;
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            ReleaseDC(HWND::default(), screen_dc);
            return None;
        }
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: raw_w,
                biHeight: -raw_h, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let Ok(bitmap) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) else {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND::default(), screen_dc);
            return None;
        };
        if bits.is_null() {
            let _ = DeleteObject(bitmap);
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND::default(), screen_dc);
            return None;
        }
        let prev = SelectObject(mem_dc, bitmap);
        let printed = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool();
        let byte_len = (raw_w as usize) * (raw_h as usize) * 4;
        let mut buffer = vec![0u8; byte_len];
        if printed {
            std::ptr::copy_nonoverlapping(bits.cast::<u8>(), buffer.as_mut_ptr(), byte_len);
        }
        if (!printed || bgra_buffer_is_blank(&buffer)) && win32::is_foreground_window(hwnd) {
            let win_dc = GetWindowDC(hwnd);
            if !win_dc.is_invalid() {
                let _ = BitBlt(mem_dc, 0, 0, raw_w, raw_h, win_dc, 0, 0, SRCCOPY);
                std::ptr::copy_nonoverlapping(bits.cast::<u8>(), buffer.as_mut_ptr(), byte_len);
                ReleaseDC(hwnd, win_dc);
            }
        }
        SelectObject(mem_dc, prev);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND::default(), screen_dc);
        if !printed && bgra_buffer_is_blank(&buffer) {
            return None;
        }
        Some(buffer)
    }
}

pub(super) fn capture_window(
    window_key: &str,
    hwnd: HWND,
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
    let Some(raw) = win32::window_raw_rect(hwnd) else {
        return json!({"error": "capture_failed"});
    };
    let Some(bgra) = capture_bgra(hwnd, raw[2], raw[3]) else {
        return json!({"error": "capture_failed"});
    };

    // Crop transparent DWM shadow border to match DWMWA_EXTENDED_FRAME_BOUNDS.
    let crop_x = (bounds[0] - raw[0]).clamp(0, raw[2] - 1) as usize;
    let crop_y = (bounds[1] - raw[1]).clamp(0, raw[3] - 1) as usize;
    let crop_w = (bounds[2].max(1) as usize).min((raw[2] as usize) - crop_x);
    let crop_h = (bounds[3].max(1) as usize).min((raw[3] as usize) - crop_y);
    let stride = (raw[2] as usize) * 4;

    let mut rgb = RgbImage::new(crop_w as u32, crop_h as u32);
    for y in 0..crop_h {
        let row = &bgra[(crop_y + y) * stride..];
        for x in 0..crop_w {
            let idx = (crop_x + x) * 4;
            rgb.put_pixel(
                x as u32,
                y as u32,
                image::Rgb([row[idx + 2], row[idx + 1], row[idx]]),
            );
        }
    }

    let longest = (crop_w as u32).max(crop_h as u32);
    let final_img = if longest > target_max {
        let scale = target_max as f64 / longest as f64;
        let nw = ((crop_w as f64 * scale).round() as u32).max(1);
        let nh = ((crop_h as f64 * scale).round() as u32).max(1);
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
