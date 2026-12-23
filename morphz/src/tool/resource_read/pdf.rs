use super::*;
use hayro::hayro_interpret::font::Glyph;
use hayro::hayro_interpret::hayro_cmap::{BfString, WritingMode};
use hayro::hayro_interpret::hayro_syntax::object::{Dict, String as PdfString};
use hayro::hayro_interpret::hayro_syntax::{LoadPdfError, Pdf};
use hayro::hayro_interpret::{
    interpret_page, BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image,
    ImageDrawProps, InterpreterCache, InterpreterSettings, SoftMask, TransformExt,
};
use hayro::kurbo::{BezPath, Rect};
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{render, PixmapSettings, RenderCache, RenderSettings};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;

pub(super) const LOCAL_PDF_INPUT_BUDGET: usize = 64 * 1024 * 1024;
const RENDER_TARGET_LONG_EDGE: f32 = 1536.0;
const MAX_RENDER_EDGE: u32 = 2048;

pub(super) fn read(
    reference: &ResourceRef,
    request: &ReadRequest,
    bytes: Vec<u8>,
    size: u64,
    limit: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let select = &request.select;
    match request.view {
        ReadView::Metadata => select.only(&[])?,
        ReadView::Auto | ReadView::Text => select.only(&["page", "offset", "limit"])?,
        ReadView::Image => select.only(&["page"])?,
        ReadView::Ocr => {
            select.only(&["page", "language", "offset", "limit"])?;
            super::media::ensure_ocr_available()?;
        }
        _ => {
            return Err(
                "READ_UNSUPPORTED_VIEW: PDF supports metadata, text, image and bytes (plus OCR where installed)"
                    .into(),
            );
        }
    }

    let reference = reference.clone();
    let request = request.clone();
    catch_unwind(AssertUnwindSafe(move || {
        read_inner(&reference, &request, bytes, size, limit)
    }))
    .map_err(|_| -> ReadError {
        "READ_DECODE_FAILED: PDF decoder could not process this document".into()
    })?
}

fn read_inner(
    reference: &ResourceRef,
    request: &ReadRequest,
    bytes: Vec<u8>,
    size: u64,
    limit: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let pdf = match Pdf::new(Arc::new(bytes)) {
        Ok(pdf) => pdf,
        Err(LoadPdfError::Decryption(_)) => {
            return Err(
                "READ_FORBIDDEN: encrypted PDF requires an authorized decrypted copy".into(),
            );
        }
        Err(LoadPdfError::Invalid) => {
            return Err("READ_DECODE_FAILED: invalid or unsupported PDF document".into());
        }
    };
    let pages = pdf.pages();
    let total_pages = u32::try_from(pages.len())
        .map_err(|_| -> ReadError { "READ_DECODE_FAILED: PDF page count overflow".into() })?;
    if total_pages == 0 {
        return Err("READ_DECODE_FAILED: PDF has no readable pages".into());
    }
    if request.view == ReadView::Metadata {
        return result(observation(
            reference,
            "metadata",
            json!({
                "kind": "pdf",
                "pages": total_pages,
                "size_bytes": size,
                "available_views": super::media::pdf_available_views(),
            }),
            None,
        ));
    }

    let select = &request.select;
    let page_num = select.page.unwrap_or(1);
    if page_num == 0 || page_num > total_pages {
        return Err("READ_RANGE: requested PDF page is outside the document".into());
    }
    let page = &pages[(page_num - 1) as usize];

    match request.view {
        ReadView::Auto | ReadView::Text => {
            let extracted = extract_page_text(page)?;
            let trimmed = extracted.trim();
            let offset = select.offset.unwrap_or(0);
            let page_limit = select.limit(8000, 12000);
            let (body, end, whole) = window(trimmed, offset, page_limit)?;
            let next = if !whole {
                Some(continuation(
                    reference,
                    "text",
                    json!({"page": page_num, "offset": end, "limit": page_limit}),
                ))
            } else if page_num < total_pages {
                Some(continuation(
                    reference,
                    "text",
                    json!({"page": page_num + 1, "limit": page_limit}),
                ))
            } else {
                None
            };
            let empty_status = if super::media::ocr_available() {
                "no_text_layer_try_image_or_ocr"
            } else {
                "no_text_layer_try_image"
            };
            result(observation(
                reference,
                "text",
                json!({
                    "page": page_num,
                    "text": body,
                    "offset": offset,
                    "end": end,
                    "status": if trimmed.is_empty() { empty_status } else { "extracted" },
                }),
                next,
            ))
        }
        ReadView::Image | ReadView::Ocr => {
            let cap = if request.view == ReadView::Ocr {
                OUTPUT_MEDIA_BUDGET
            } else {
                limit
            };
            let pixels = render_page_png(page, cap)?;
            let (width, height) = super::media::image_dimensions(&pixels)?;
            if request.view == ReadView::Ocr {
                return super::media::ocr(
                    reference,
                    &pixels,
                    select,
                    json!({"page": page_num, "derived": true}),
                );
            }
            with_media(
                observation(
                    reference,
                    "image",
                    json!({
                        "page": page_num,
                        "width": width,
                        "height": height,
                        "derived_from": "pdf_render",
                        "media_type": "image/png",
                    }),
                    None,
                ),
                vec![attach(format!("page-{page_num}.png"), "image/png", pixels)],
            )
        }
        _ => Err(
            "READ_UNSUPPORTED_VIEW: PDF supports metadata, text, image and bytes (plus OCR where installed)"
                .into(),
        ),
    }
}

fn render_page_png(
    page: &hayro::hayro_syntax::page::Page<'_>,
    cap: usize,
) -> Result<Vec<u8>, ReadError> {
    let (width, height) = page.render_dimensions();
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return Err("READ_DECODE_FAILED: PDF page has invalid dimensions".into());
    }
    let base_long = width.max(height);
    let max_scale = (MAX_RENDER_EDGE as f32 / base_long).max(0.01);
    let mut scale = (RENDER_TARGET_LONG_EDGE / base_long)
        .clamp(0.1, 3.0)
        .min(max_scale);
    let cache = RenderCache::new();
    let interpreter_settings = InterpreterSettings::default();
    let render_settings = RenderSettings::default();

    for attempt in 0..2 {
        let x_scale = (scale.max(1.0 / width)).min(MAX_RENDER_EDGE as f32 / width);
        let y_scale = (scale.max(1.0 / height)).min(MAX_RENDER_EDGE as f32 / height);
        let pixmap = render(
            page,
            &cache,
            &interpreter_settings,
            &render_settings,
            &PixmapSettings {
                x_scale,
                y_scale,
                bg_color: WHITE,
            },
        );
        let png = pixmap.into_png().map_err(|_| -> ReadError {
            "READ_DECODE_FAILED: failed to encode PDF page PNG".into()
        })?;
        if png.len() <= cap {
            return Ok(png);
        }
        if attempt == 0 && scale * 0.5 >= 0.25 {
            scale *= 0.5;
        } else {
            return Err(
                "READ_OUTPUT_LIMIT: rendered PDF page exceeds the attachment budget".into(),
            );
        }
    }
    Err("READ_OUTPUT_LIMIT: rendered PDF page exceeds the attachment budget".into())
}

fn extract_page_text(page: &hayro::hayro_syntax::page::Page<'_>) -> Result<String, ReadError> {
    let (width, height) = page.render_dimensions();
    let transform = page.initial_transform(true).to_kurbo();
    let target = Rect::new(
        0.0,
        0.0,
        f64::from(width.max(1.0)),
        f64::from(height.max(1.0)),
    );
    let cache = InterpreterCache::new();
    let mut context = Context::new(
        transform,
        target,
        &cache,
        page.xref(),
        InterpreterSettings::default(),
    );
    let mut extractor = PdfTextExtractor::default();
    interpret_page(page, &mut context, &mut extractor);
    if extractor.overflow {
        return Err("READ_OUTPUT_LIMIT: extracted PDF page text exceeds its byte budget".into());
    }
    Ok(extractor.output)
}

#[derive(Clone)]
struct LastPlaced {
    x: f64,
    y: f64,
    end_x: f64,
    end_y: f64,
    font_size: f64,
    last_char: Option<char>,
    vertical: bool,
}

#[derive(Default)]
struct PdfTextExtractor {
    output: String,
    overflow: bool,
    last: Option<LastPlaced>,
    last_fill_run: Option<((i64, i64), String)>,
    actual_text_stack: Vec<bool>,
    suppress_glyphs: usize,
}

impl PdfTextExtractor {
    fn push_str_bounded(&mut self, text: &str) -> bool {
        if self.overflow {
            return false;
        }
        if self.output.len().saturating_add(text.len()) > TEXT_BUDGET {
            self.overflow = true;
            return false;
        }
        self.output.push_str(text);
        true
    }

    fn push_char_bounded(&mut self, ch: char) -> bool {
        if self.overflow {
            return false;
        }
        if self.output.len().saturating_add(ch.len_utf8()) > TEXT_BUDGET {
            self.overflow = true;
            return false;
        }
        self.output.push(ch);
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn place_text(
        &mut self,
        text: &str,
        x: f64,
        y: f64,
        end_x: f64,
        end_y: f64,
        font_size: f64,
        vertical: bool,
    ) {
        let mut chars = text.chars();
        let Some(first_ch) = chars.next() else {
            return;
        };
        let last_ch = chars.next_back().unwrap_or(first_ch);

        if let Some(prev) = &self.last {
            let ref_size = prev.font_size.max(font_size).max(1.0);
            if vertical && prev.vertical {
                let same_col =
                    (x - prev.x).abs() <= ref_size * 0.45 && y >= prev.end_y - ref_size * 0.35;
                if !same_col {
                    if !self.push_char_bounded('\n') {
                        return;
                    }
                } else {
                    let gap = y - prev.end_y;
                    let threshold = if is_cjk(first_ch) && prev.last_char.is_some_and(is_cjk) {
                        ref_size * 0.45
                    } else {
                        ref_size * 0.20
                    };
                    if gap > threshold
                        && !first_ch.is_whitespace()
                        && !prev.last_char.is_some_and(char::is_whitespace)
                        && !self.push_char_bounded(' ')
                    {
                        return;
                    }
                }
            } else {
                let same_line =
                    (y - prev.y).abs() <= ref_size * 0.45 && x >= prev.end_x - ref_size * 0.35;
                if !same_line {
                    let sep = if (y - prev.y) > ref_size * 1.65 {
                        "\n\n"
                    } else {
                        "\n"
                    };
                    if !self.push_str_bounded(sep) {
                        return;
                    }
                } else {
                    let gap = x - prev.end_x;
                    let threshold = if is_cjk(first_ch) && prev.last_char.is_some_and(is_cjk) {
                        ref_size * 0.45
                    } else {
                        ref_size * 0.20
                    };
                    if gap > threshold
                        && !first_ch.is_whitespace()
                        && !prev.last_char.is_some_and(char::is_whitespace)
                        && !self.push_char_bounded(' ')
                    {
                        return;
                    }
                }
            }
        }

        if !self.push_str_bounded(text) {
            return;
        }
        self.last = Some(LastPlaced {
            x,
            y,
            end_x,
            end_y,
            font_size,
            last_char: Some(last_ch),
            vertical,
        });
    }
}

impl<'a> Device<'a> for PdfTextExtractor {
    fn draw_path(&mut self, _: &BezPath, _: DrawProps<'a>, _: &DrawMode) {}

    fn push_clip_path(&mut self, _: &ClipPath) {}

    fn push_transparency_group(
        &mut self,
        _: f32,
        _: Option<SoftMask<'a>>,
        _: BlendMode,
        _: bool,
        _: bool,
    ) {
    }

    fn draw_glyph_run(
        &mut self,
        glyph_run: &hayro::hayro_interpret::font::GlyphRun<'_, 'a>,
        props: DrawProps<'a>,
        draw_mode: &DrawMode,
    ) {
        if self.overflow || self.suppress_glyphs > 0 {
            return;
        }

        let vertical = glyph_run.writing_mode() == WritingMode::Vertical;
        let mut run_text = String::new();
        let mut first_pos: Option<(i64, i64)> = None;
        let mut placed = Vec::with_capacity(glyph_run.glyphs().len());

        for glyph in glyph_run.glyphs() {
            let Some(unicode) = glyph.as_unicode() else {
                continue;
            };
            let mut text = match unicode {
                BfString::Char(ch) => {
                    if ch == '\0' {
                        continue;
                    }
                    ch.to_string()
                }
                BfString::String(s) => s.replace('\0', ""),
            };
            if text.is_empty() {
                continue;
            }
            let full = props.transform * glyph.transform();
            let [a, b, c, d, x, y] = full.as_coeffs();
            if !x.is_finite() || !y.is_finite() {
                continue;
            }
            let scale_x = a.hypot(b);
            let scale_y = c.hypot(d);
            let font_size = (scale_y * 1000.0).max(scale_x * 1000.0).max(1.0);
            let advance_em = match &**glyph {
                Glyph::Outline(g) => g.advance_width(),
                Glyph::Type3(g) => g.advance_width(),
            }
            .unwrap_or(500.0) as f64;
            let advance_x = if vertical {
                0.0
            } else {
                (advance_em * scale_x).max(0.0)
            };
            let advance_y = if vertical {
                (advance_em * scale_y).max(0.0)
            } else {
                0.0
            };
            if first_pos.is_none() {
                first_pos = Some(((x * 100.0).round() as i64, (y * 100.0).round() as i64));
            }
            run_text.push_str(&text);
            placed.push((
                std::mem::take(&mut text),
                x,
                y,
                x + advance_x,
                y + advance_y,
                font_size,
            ));
        }

        if placed.is_empty() {
            return;
        }
        let pos_key = first_pos.unwrap_or((0, 0));
        match draw_mode {
            DrawMode::Fill(_) => {
                self.last_fill_run = Some((pos_key, run_text));
            }
            DrawMode::Stroke(_) => {
                if self
                    .last_fill_run
                    .take()
                    .is_some_and(|(prev_pos, prev_text)| {
                        prev_pos == pos_key && prev_text == run_text
                    })
                {
                    return;
                }
            }
            DrawMode::FillAndStroke(_, _) | DrawMode::Invisible => {
                self.last_fill_run = None;
            }
        }

        for (text, x, y, end_x, end_y, font_size) in placed {
            self.place_text(&text, x, y, end_x, end_y, font_size, vertical);
            if self.overflow {
                break;
            }
        }
    }

    fn draw_image(&mut self, _: Image<'a, '_>, _: ImageDrawProps<'a>) {}

    fn pop_clip(&mut self) {}

    fn pop_transparency_group(&mut self) {}

    fn begin_marked_content(&mut self, _tag: &[u8], properties: Option<&Dict<'_>>) {
        let mut pushed_actual_text = false;
        if let Some(dict) = properties {
            if let Some(raw) = dict.get::<PdfString<'_>>(b"ActualText") {
                if let Some(decoded) = decode_pdf_text_string(raw.as_bytes()) {
                    let clean = decoded.replace('\0', "");
                    if !clean.is_empty() {
                        if let Some(prev) = &self.last {
                            let first_ch = clean.chars().next().unwrap_or(' ');
                            if !first_ch.is_whitespace()
                                && !prev.last_char.is_some_and(char::is_whitespace)
                                && !is_cjk(first_ch)
                                && !prev.last_char.is_some_and(is_cjk)
                            {
                                let _ = self.push_char_bounded(' ');
                            }
                        }
                        if self.push_str_bounded(&clean) {
                            let last_ch = clean.chars().next_back();
                            if let Some(prev) = self.last.as_mut() {
                                prev.last_char = last_ch;
                            } else {
                                self.last = Some(LastPlaced {
                                    x: 0.0,
                                    y: 0.0,
                                    end_x: 0.0,
                                    end_y: 0.0,
                                    font_size: 12.0,
                                    last_char: last_ch,
                                    vertical: false,
                                });
                            }
                        }
                        pushed_actual_text = true;
                    }
                }
            }
        }
        if pushed_actual_text {
            self.suppress_glyphs += 1;
        }
        self.actual_text_stack.push(pushed_actual_text);
    }

    fn end_marked_content(&mut self) {
        if self.actual_text_stack.pop() == Some(true) {
            self.suppress_glyphs = self.suppress_glyphs.saturating_sub(1);
        }
    }
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0xFF00..=0xFFEF
            | 0x20000..=0x2A6DF
    )
}

fn decode_pdf_text_string(bytes: &[u8]) -> Option<String> {
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let rest = &bytes[2..];
        if !rest.len().is_multiple_of(2) {
            return None;
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16(&units).ok();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return Some(s.to_owned());
    }
    Some(bytes.iter().map(|&b| pdf_doc_byte_to_char(b)).collect())
}

fn pdf_doc_byte_to_char(byte: u8) -> char {
    match byte {
        0x18 => '\u{02D8}',
        0x19 => '\u{02C7}',
        0x1A => '\u{02C6}',
        0x1B => '\u{02D9}',
        0x1C => '\u{02DD}',
        0x1D => '\u{02DB}',
        0x1E => '\u{02DA}',
        0x1F => '\u{02DC}',
        0x80 => '\u{2022}',
        0x81 => '\u{2020}',
        0x82 => '\u{2021}',
        0x83 => '\u{2026}',
        0x84 => '\u{2014}',
        0x85 => '\u{2013}',
        0x86 => '\u{0192}',
        0x87 => '\u{2044}',
        0x88 => '\u{2039}',
        0x89 => '\u{203A}',
        0x8A => '\u{2212}',
        0x8B => '\u{2030}',
        0x8C => '\u{201E}',
        0x8D => '\u{201C}',
        0x8E => '\u{201D}',
        0x8F => '\u{2018}',
        0x90 => '\u{2019}',
        0x91 => '\u{201A}',
        0x92 => '\u{2122}',
        0x93 => '\u{FB01}',
        0x94 => '\u{FB02}',
        0x95 => '\u{0141}',
        0x96 => '\u{0152}',
        0x97 => '\u{0160}',
        0x98 => '\u{0178}',
        0x99 => '\u{017D}',
        0x9A => '\u{0131}',
        0x9B => '\u{0142}',
        0x9C => '\u{0153}',
        0x9D => '\u{0161}',
        0x9E => '\u{017E}',
        0xA0 => '\u{20AC}',
        _ => char::from(byte),
    }
}
