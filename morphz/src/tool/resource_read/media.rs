use super::*;
use image::{ImageFormat, ImageReader};
use serde_json::Value;
#[cfg(target_os = "linux")]
use std::ffi::OsStr;
use std::ffi::OsString;
use std::fs::File;
use std::io::Cursor;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};

const PIXELS: u64 = 25_000_000;
const FRAME_EDGE: u32 = 1024;
const MAX_CLIP_MS: u64 = 10_000;
const MAX_FRAME_SPAN_MS: u64 = 120_000;
const MAX_TICK: u64 = 86_400_000;
const PROBE_BYTES: usize = 1024 * 1024;
const CHILD_DEADLINE: Duration = Duration::from_secs(9);

pub(super) fn read(
    reference: &ResourceRef,
    name: &str,
    format: Format,
    request: &ReadRequest,
    bytes: &[u8],
    limit: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    match format {
        Format::Image => image_read(reference, name, bytes, request, limit),
        Format::Pdf => pdf(
            reference,
            request,
            &IsolatedInput::new(bytes)?,
            bytes.len() as u64,
            limit,
        ),
        Format::Audio | Format::Video => av(
            reference,
            format,
            request,
            &IsolatedInput::new(bytes)?,
            demuxer(name, bytes)?,
            bytes.len() as u64,
            limit,
        ),
        _ => unreachable!("only media formats enter the media reader"),
    }
}

pub(super) struct LocalMedia<'a> {
    pub name: &'a str,
    pub format: Format,
    pub header: &'a [u8],
    pub file: &'a File,
    pub size: u64,
}

pub(super) fn read_local(
    reference: &ResourceRef,
    request: &ReadRequest,
    source: LocalMedia<'_>,
    limit: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let LocalMedia {
        name,
        format,
        header,
        file,
        size,
    } = source;
    let input = IsolatedInput::from_file(file, format)?;
    match format {
        Format::Pdf => pdf(reference, request, &input, size, limit),
        Format::Video | Format::Audio => av(
            reference,
            format,
            request,
            &input,
            demuxer(name, header)?,
            size,
            limit,
        ),
        _ => unreachable!("local seekable decoders are PDF/audio/video"),
    }
}

type BoundedImage<'a> = (ImageReader<Cursor<&'a [u8]>>, u32, u32);

fn open_image(bytes: &[u8]) -> Result<BoundedImage<'_>, ReadError> {
    let dimensions = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()?
        .into_dimensions()?;
    validate_dimensions(dimensions.0, dimensions.1)?;
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    Ok((reader, dimensions.0, dimensions.1))
}

fn validate_dimensions(width: u32, height: u32) -> Result<(), ReadError> {
    if width == 0
        || height == 0
        || width > 16384
        || height > 16384
        || u64::from(width) * u64::from(height) > PIXELS
    {
        return Err("READ_IMAGE_LIMIT: dimensions exceed the pixel budget".into());
    }
    Ok(())
}

pub(crate) fn image_dimensions(bytes: &[u8]) -> Result<(u32, u32), ReadError> {
    let (_, width, height) = open_image(bytes)?;
    Ok((width, height))
}

fn image_read(
    reference: &ResourceRef,
    name: &str,
    bytes: &[u8],
    request: &ReadRequest,
    limit: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let (reader, width, height) = open_image(bytes)?;
    let mime =
        supported_image_media_type(bytes).ok_or("READ_UNSUPPORTED_TYPE: unknown image type")?;
    match request.view {
        ReadView::Metadata => {
            request.select.only(&[])?;
            result(observation(
                reference,
                "metadata",
                json!({"kind":"image","name":name,"media_type":mime,"width":width,"height":height,
                "size_bytes":bytes.len(),"available_views":["metadata","image","ocr","bytes"]}),
                None,
            ))
        }
        ReadView::Auto | ReadView::Image | ReadView::Ocr => {
            let selector = &request.select;
            selector.only(if request.view == ReadView::Ocr {
                &["crop", "language", "limit", "offset"]
            } else {
                &["crop", "original"]
            })?;
            if selector.original == Some(true) && selector.crop.is_some() {
                return Err(
                    "READ_INVALID_SELECTION: original and crop are mutually exclusive".into(),
                );
            }
            if request.view != ReadView::Ocr
                && selector.crop.is_none()
                && (selector.original == Some(true) || (width <= 2048 && height <= 2048))
            {
                if bytes.len() > limit {
                    return Err(
                        "READ_OUTPUT_LIMIT: original image exceeds the attachment budget".into(),
                    );
                }
                return with_media(
                    observation(
                        reference,
                        "image",
                        json!({"width":width,"height":height,"original":true,"media_type":mime}),
                        None,
                    ),
                    vec![attach(name.into(), mime, bytes.to_vec())],
                );
            }
            let mut image = reader.decode()?;
            if let Some([x, y, w, h]) = selector.crop {
                if w == 0
                    || h == 0
                    || x.checked_add(w).is_none_or(|v| v > width)
                    || y.checked_add(h).is_none_or(|v| v > height)
                {
                    return Err("READ_RANGE: requested crop is outside the original image".into());
                }
                image = image.crop_imm(x, y, w, h);
            }
            if request.view != ReadView::Ocr && (image.width() > 2048 || image.height() > 2048) {
                image = image.thumbnail(2048, 2048);
            }
            let mut png = Cursor::new(Vec::new());
            image.write_to(&mut png, ImageFormat::Png)?;
            let png = png.into_inner();
            if request.view == ReadView::Ocr {
                return ocr(
                    reference,
                    &png,
                    selector,
                    json!({"crop":selector.crop,"derived":true}),
                );
            }
            if png.len() > limit {
                return Err("READ_OUTPUT_LIMIT: choose a smaller image region".into());
            }
            with_media(
                observation(
                    reference,
                    "image",
                    json!({"width":image.width(),"height":image.height(),
                "original":false,"crop":selector.crop,"media_type":"image/png"}),
                    None,
                ),
                vec![attach("image-preview.png".into(), "image/png", png)],
            )
        }
        _ => Err("READ_UNSUPPORTED_VIEW: images support metadata, image, OCR and bytes".into()),
    }
}

fn pdf(
    reference: &ResourceRef,
    request: &ReadRequest,
    input: &IsolatedInput,
    size: u64,
    limit: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let select = &request.select;
    if request.view == ReadView::Metadata {
        select.only(&[])?;
        let info = input.command("pdfinfo", &["input"], PROBE_BYTES)?.stdout;
        let info = String::from_utf8(info)?;
        let pages = info
            .lines()
            .find_map(|line| line.strip_prefix("Pages:")?.trim().parse::<u32>().ok())
            .ok_or("READ_DECODE_FAILED: PDF page count was unavailable")?;
        return result(observation(
            reference,
            "metadata",
            json!({"kind":"pdf","pages":pages,"size_bytes":size,
            "available_views":["metadata","text","image","ocr","bytes"]}),
            None,
        ));
    }
    let page = select.page.unwrap_or(1);
    let index = page.to_string();
    match request.view {
        ReadView::Auto | ReadView::Text => {
            select.only(&["page", "offset", "limit"])?;
            let extracted = input
                .command(
                    "pdftotext",
                    &[
                        "-f", &index, "-l", &index, "-layout", "-enc", "UTF-8", "input", "-",
                    ],
                    TEXT_BUDGET,
                )?
                .stdout;
            let text = std::str::from_utf8(&extracted)?.trim();
            let offset = select.offset.unwrap_or(0);
            let (body, end, whole) = window(text, offset, select.limit(8000, 12000))?;
            let next = if !whole {
                Some(continuation(
                    reference,
                    "text",
                    json!({"page":page,"offset":end,"limit":select.limit(8000,12000)}),
                ))
            } else {
                // pdfinfo reads the page tree, not the text or rendered pixels.
                let info = input.command("pdfinfo", &["input"], PROBE_BYTES)?.stdout;
                std::str::from_utf8(&info)?
                    .lines()
                    .find_map(|line| line.strip_prefix("Pages:")?.trim().parse::<u32>().ok())
                    .filter(|total| page < *total)
                    .map(|_| {
                        continuation(
                            reference,
                            "text",
                            json!({"page":page+1,"limit":select.limit(8000,12000)}),
                        )
                    })
            };
            result(observation(
                reference,
                "text",
                json!({"page":page,"text":body,"offset":offset,"end":end,
                "status":if text.is_empty() {"no_text_layer_try_image_or_ocr"} else {"extracted"}}),
                next,
            ))
        }
        ReadView::Image | ReadView::Ocr => {
            select.only(if request.view == ReadView::Ocr {
                &["page", "language", "offset", "limit"]
            } else {
                &["page"]
            })?;
            let cap = if request.view == ReadView::Ocr {
                OUTPUT_MEDIA_BUDGET
            } else {
                limit
            };
            let pixels = input
                .command(
                    "pdftoppm",
                    &[
                        "-f",
                        &index,
                        "-l",
                        &index,
                        "-scale-to",
                        "1536",
                        "-singlefile",
                        "-png",
                        "input",
                    ],
                    cap,
                )?
                .stdout;
            let (width, height) = image_dimensions(&pixels)?;
            if request.view == ReadView::Ocr {
                return ocr(
                    reference,
                    &pixels,
                    select,
                    json!({"page":page,"derived":true}),
                );
            }
            with_media(
                observation(
                    reference,
                    "image",
                    json!({"page":page,"width":width,"height":height,
                "derived_from":"pdf_render","media_type":"image/png"}),
                    None,
                ),
                vec![attach(format!("page-{page}.png"), "image/png", pixels)],
            )
        }
        _ => Err("READ_UNSUPPORTED_VIEW: PDF supports metadata, text, image and OCR".into()),
    }
}

fn ocr(
    reference: &ResourceRef,
    png: &[u8],
    select: &ReadSelection,
    location: Value,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let input = IsolatedInput::new(png)?;
    let language = select.language.as_deref().unwrap_or("eng");
    let text = input
        .command(
            "tesseract",
            &["input", "stdout", "-l", language],
            TEXT_BUDGET,
        )?
        .stdout;
    let text = std::str::from_utf8(&text)?;
    text_page(reference, text.trim(), select, "ocr", location)
}

fn seconds(ms: u64) -> String {
    format!("{}.{:03}", ms / 1000, ms % 1000)
}
fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|n| n.is_finite())
}
fn duration_ms(value: &Value) -> Option<u64> {
    number(&value["format"]["duration"])
        .filter(|n| *n >= 0.0 && *n <= u64::MAX as f64 / 1000.0)
        .map(|n| (n * 1000.0).round() as u64)
}
fn chosen_track<'a>(
    probe: &'a Value,
    select: &ReadSelection,
    kind: &str,
) -> Result<&'a Value, ReadError> {
    probe["streams"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| {
            v["codec_type"] == kind
                && v["disposition"]["attached_pic"] != 1
                && select.track.is_none_or(|index| v["index"] == index)
        })
        .ok_or_else(|| format!("READ_NO_TRACK: no selected {kind} track").into())
}

fn probe(input: &IsolatedInput, demuxer: &str) -> Result<Value, ReadError> {
    let (protocol, source) = input.av_source();
    let bytes=input.command("ffprobe",&["-v","error","-max_alloc","67108864","-protocol_whitelist",protocol,
        "-format_whitelist",demuxer,"-show_entries",
        "format=format_name,start_time,duration:stream=index,codec_type,codec_name,start_time,time_base,width,height,channels,sample_rate:stream_disposition=attached_pic:stream_tags=language:stream_side_data=rotation",
        "-of","json",source],PROBE_BYTES)?.stdout;
    let probe: Value = serde_json::from_slice(&bytes)?;
    let tracks = probe["streams"]
        .as_array()
        .ok_or("READ_DECODE_FAILED: no recognized media tracks")?;
    if tracks.is_empty() || tracks.len() > 64 {
        return Err("READ_MEDIA_LIMIT: unsupported number of tracks".into());
    }
    Ok(probe)
}

fn demuxer(name: &str, bytes: &[u8]) -> Result<&'static str, ReadError> {
    let ext = extension(name);
    let format = if bytes.get(4..8) == Some(b"ftyp")
        || bytes.get(4..8) == Some(b"moov")
        || (bytes.get(4..8) == Some(b"wide") && matches!(ext.as_str(), "mov" | "mp4"))
    {
        "mov,mp4,m4a,3gp,3g2,mj2"
    } else if bytes.starts_with(b"\x1a\x45\xdf\xa3") {
        "matroska,webm"
    } else if bytes.get(8..12) == Some(b"WAVE")
        && (bytes.starts_with(b"RIFF") || bytes.starts_with(b"RF64"))
    {
        "wav"
    } else if bytes.starts_with(b"fLaC") {
        "flac"
    } else if bytes.starts_with(b"OggS") {
        "ogg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"AVI ") {
        "avi"
    } else if bytes.starts_with(b"ID3")
        || bytes.first() == Some(&255) && bytes.get(1).is_some_and(|b| b & 0xe0 == 0xe0)
    {
        if ext == "aac" {
            "aac"
        } else {
            "mp3"
        }
    } else {
        return Err("READ_UNSUPPORTED_TYPE: unrecognized audio/video container; playlist and dependent media formats are never opened".into());
    };
    Ok(format)
}

fn av(
    reference: &ResourceRef,
    format: Format,
    request: &ReadRequest,
    input: &IsolatedInput,
    demuxer: &str,
    size: u64,
    limit: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let select = &request.select;
    let info = probe(input, demuxer)?;
    let (protocol, source) = input.av_source();
    let duration = duration_ms(&info);
    match request.view {
        ReadView::Auto | ReadView::Metadata => {
            select.only(&[])?;
            let mut views = vec!["metadata", "clip", "bytes"];
            if chosen_track(&info, select, "video").is_ok() {
                views.push("frames");
            }
            if chosen_track(&info, select, "subtitle").is_ok() {
                views.push("transcript");
            }
            result(observation(
                reference,
                "metadata",
                json!({"kind":if format==Format::Video {"video"} else {"audio"},
                "duration_ms":duration,"container":info["format"]["format_name"],"tracks":info["streams"],
                "available_views":views,"size_bytes":size}),
                None,
            ))
        }
        ReadView::Frames => {
            select.only(&["at_ms", "start_ms", "end_ms", "max_frames", "track"])?;
            let track = chosen_track(&info, select, "video")?;
            let dimensions = (
                track["width"].as_u64().unwrap_or_default(),
                track["height"].as_u64().unwrap_or_default(),
            );
            validate_dimensions(u32::try_from(dimensions.0)?, u32::try_from(dimensions.1)?)?;
            let starts_at = number(&info["format"]["start_time"]).unwrap_or(0.0);
            let index = track["index"]
                .as_u64()
                .ok_or("READ_DECODE_FAILED: missing video track index")?;
            let targets = if let Some(at) = select.at_ms {
                if select.start_ms.is_some()
                    || select.end_ms.is_some()
                    || select.max_frames.is_some()
                {
                    return Err(
                        "READ_INVALID_SELECTION: give one timestamp or one bounded interval".into(),
                    );
                }
                if at >= MAX_TICK || duration.is_some_and(|length| at >= length) {
                    return Err("READ_RANGE: timestamp outside the video".into());
                }
                vec![at]
            } else {
                let (a, b) = interval(select, duration, MAX_FRAME_SPAN_MS)?;
                let n = select.max_frames.unwrap_or(4) as u64;
                (0..n).map(|i| a + (b - a) * i / n).collect()
            };
            let mut attachments = Vec::with_capacity(targets.len());
            let mut frames = Vec::with_capacity(targets.len());
            let began = std::time::Instant::now();
            let mut remaining = limit;
            for at in targets {
                if began.elapsed() > Duration::from_secs(15) {
                    return Err("READ_MEDIA_TIMEOUT: frame sample budget expired".into());
                }
                let frame = frame_at(input, demuxer, index, starts_at, at, remaining)?;
                remaining -= frame.0.len();
                let name = format!("frame-{at}ms.png");
                let dimensions = image_dimensions(&frame.0)?;
                frames.push(
                    json!({"name":name,"requested_ms":at,"presentation_ms":frame.1,"track":index,
                    "width":dimensions.0,"height":dimensions.1}),
                );
                attachments.push(attach(name, "image/png", frame.0));
            }
            with_media(
                observation(
                    reference,
                    "frames",
                    json!({"frames":frames,"sampled":true,"timeline_origin":"container_start","source_start_seconds":starts_at,
                "rule":"latest presented frame at or before each uniformly spaced request; not continuous coverage",
                "start_ms":select.start_ms,"end_ms":select.end_ms}),
                    None,
                ),
                attachments,
            )
        }
        ReadView::Clip => {
            select.only(&["start_ms", "end_ms", "track"])?;
            let (a, b) = interval(select, duration, MAX_CLIP_MS)?;
            let start = seconds(a);
            let length = seconds(b - a);
            let video = chosen_track(&info, select, "video").ok();
            if let Some(v) = video {
                validate_dimensions(
                    u32::try_from(v["width"].as_u64().unwrap_or_default())?,
                    u32::try_from(v["height"].as_u64().unwrap_or_default())?,
                )?;
            }
            let audio = if video.is_some() {
                chosen_track(&info, &ReadSelection::default(), "audio").ok()
            } else {
                chosen_track(&info, select, "audio").ok()
            };
            if video.is_none() && audio.is_none() {
                return Err("READ_NO_TRACK: no selected audio or video track".into());
            }
            let mut args = vec![
                "-v",
                "error",
                "-nostdin",
                "-max_alloc",
                "67108864",
                "-threads",
                "1",
                "-protocol_whitelist",
                protocol,
                "-format_whitelist",
                demuxer,
                "-ss",
                &start,
                "-i",
                source,
                "-t",
                &length,
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-sn",
                "-dn",
            ];
            let audio_map = audio.map(|v| format!("0:{}", v["index"]));
            let video_map = video.map(|v| format!("0:{}", v["index"]));
            if let Some(v) = &video_map {
                args.extend(["-map", v]);
                if let Some(a) = &audio_map {
                    args.extend(["-map", a, "-c:a", "aac", "-b:a", "64k"]);
                }
                args.extend([
                    "-vf",
                    "scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2",
                    "-r",
                    "24",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-threads",
                    "2",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "27",
                    "-movflags",
                    "+frag_keyframe+empty_moov+default_base_moof",
                    "-f",
                    "mp4",
                    "pipe:1",
                ]);
            } else {
                args.extend([
                    "-map",
                    audio_map.as_deref().expect("audio track exists"),
                    "-vn",
                    "-ac",
                    "1",
                    "-ar",
                    "16000",
                    "-c:a",
                    "pcm_s16le",
                    "-f",
                    "wav",
                    "pipe:1",
                ]);
            }
            let mut clip = input.command("ffmpeg", &args, limit)?.stdout;
            if video.is_none() {
                patch_pipe_wav(&mut clip)?;
            }
            if clip.is_empty() {
                return Err("READ_NO_CONTENT: the selected interval has no media".into());
            }
            let clip_input = IsolatedInput::new(&clip)?;
            let clip_info = probe(
                &clip_input,
                if video.is_some() {
                    "mov,mp4,m4a,3gp,3g2,mj2"
                } else {
                    "wav"
                },
            )?;
            let actual = duration_ms(&clip_info)
                .filter(|ms| *ms > 0)
                .ok_or("READ_NO_CONTENT: decoded clip has no duration")?;
            let (name, mime) = if video.is_some() {
                ("clip.mp4", "video/mp4")
            } else {
                ("clip.wav", "audio/wav")
            };
            with_media(
                observation(
                    reference,
                    "clip",
                    json!({"requested":{"start_ms":a,"end_ms":b},
                "output_duration_ms":actual,"contains_audio":chosen_track(&clip_info,&ReadSelection::default(),"audio").is_ok(),
                "contains_video":chosen_track(&clip_info,&ReadSelection::default(),"video").is_ok(),
                "media_type":mime,"delivery":"native attachment when supported by the selected model/provider"}),
                    None,
                ),
                vec![attach(name.into(), mime, clip)],
            )
        }
        ReadView::Transcript => {
            select.only(&["start_ms", "end_ms", "track", "offset", "limit"])?;
            let track=chosen_track(&info,select,"subtitle").map_err(|_|"READ_NO_TRANSCRIPT: no existing text subtitle track; use clip to hear the source or a registered transcription provider")?;
            let map = format!("0:{}", track["index"]);
            // No audio inference. Existing embedded text subtitles only.
            let subtitles = input
                .command(
                    "ffmpeg",
                    &[
                        "-nostdin",
                        "-v",
                        "error",
                        "-protocol_whitelist",
                        protocol,
                        "-format_whitelist",
                        demuxer,
                        "-i",
                        source,
                        "-map",
                        &map,
                        "-f",
                        "srt",
                        "pipe:1",
                    ],
                    TEXT_BUDGET,
                )?
                .stdout;
            documents::transcript(
                reference,
                std::str::from_utf8(&subtitles)?,
                select,
                json!({"track":track["index"],"source":"embedded_subtitles"}),
            )
        }
        _ => Err(
            "READ_UNSUPPORTED_VIEW: media supports metadata, frames, clip or existing transcript"
                .into(),
        ),
    }
}

fn interval(
    select: &ReadSelection,
    duration: Option<u64>,
    max: u64,
) -> Result<(u64, u64), ReadError> {
    let (a, b) = select
        .start_ms
        .zip(select.end_ms)
        .ok_or("READ_INVALID_SELECTION: provide start_ms and end_ms")?;
    if a >= b || b > MAX_TICK || b - a > max || duration.is_some_and(|d| b > d) {
        return Err("READ_RANGE: invalid or over-budget time interval".into());
    }
    Ok((a, b))
}

fn frame_at(
    input: &IsolatedInput,
    demuxer: &str,
    index: u64,
    origin: f64,
    at: u64,
    limit: usize,
) -> Result<(Vec<u8>, u64), ReadError> {
    // Seek on input, but let the demuxer seek back to a keyframe. ffprobe
    // reports the decoder's presentation timestamps (not nominal FPS).
    let t = origin + at as f64 / 1000.0;
    let scan_start = (t - 1.5).max(origin);
    let seek = format!("{scan_start:.6}%{:.6}", t + 0.250);
    let selector = index.to_string();
    let (protocol, source) = input.av_source();
    let timestamps = input
        .command(
            "ffprobe",
            &[
                "-v",
                "error",
                "-max_alloc",
                "67108864",
                "-threads",
                "1",
                "-protocol_whitelist",
                protocol,
                "-format_whitelist",
                demuxer,
                "-select_streams",
                &selector,
                "-read_intervals",
                &seek,
                "-show_frames",
                "-show_entries",
                "frame=best_effort_timestamp,best_effort_timestamp_time",
                "-of",
                "json",
                source,
            ],
            PROBE_BYTES,
        )?
        .stdout;
    let frame_json: Value = serde_json::from_slice(&timestamps)?;
    let selected = frame_json["frames"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|frame| {
            Some((
                frame["best_effort_timestamp"].as_i64()?,
                number(&frame["best_effort_timestamp_time"])?,
            ))
        })
        .filter(|(_, pts)| *pts >= origin - 0.000_001 && *pts <= t + 0.000_001)
        .max_by(|(_, a), (_, b)| a.total_cmp(b))
        .ok_or("READ_RANGE: no presented frame in the bounded decoded range at that timestamp")?;
    let map = format!("0:{index}");
    let start = seconds(((selected.1 - origin - 1.0).max(0.0) * 1000.0) as u64);
    let filter=format!("select=eq(pts\\,{}),scale='min({FRAME_EDGE},iw)':'min({FRAME_EDGE},ih)':force_original_aspect_ratio=decrease",selected.0);
    let output = input
        .command(
            "ffmpeg",
            &[
                "-v",
                "error",
                "-nostdin",
                "-max_alloc",
                "67108864",
                "-threads",
                "1",
                "-filter_threads",
                "1",
                "-protocol_whitelist",
                protocol,
                "-format_whitelist",
                demuxer,
                "-ss",
                &start,
                "-noaccurate_seek",
                "-copyts",
                "-i",
                source,
                "-map",
                &map,
                "-an",
                "-vf",
                &filter,
                "-frames:v",
                "1",
                "-c:v",
                "png",
                "-f",
                "image2pipe",
                "pipe:1",
            ],
            limit,
        )?
        .stdout;
    if output.is_empty() {
        return Err("READ_DECODE_FAILED: selected presentation timestamp did not decode".into());
    }
    Ok((
        output,
        ((selected.1 - origin).max(0.0) * 1000.0).round() as u64,
    ))
}

fn patch_pipe_wav(bytes: &mut [u8]) -> Result<(), ReadError> {
    if !bytes.starts_with(b"RIFF") || bytes.get(8..12) != Some(b"WAVE") {
        return Err("READ_DECODE_FAILED: unexpected audio output".into());
    }
    let end = bytes.len();
    bytes[4..8].copy_from_slice(&((end - 8) as u32).to_le_bytes());
    let mut start = 12;
    while let Some(header) = bytes.get(start..start + 8) {
        if &header[..4] == b"data" {
            bytes[start + 4..start + 8].copy_from_slice(&((end - start - 8) as u32).to_le_bytes());
            return Ok(());
        }
        let n = u32::from_le_bytes(header[4..8].try_into()?) as usize;
        start = start.saturating_add(8 + n + (n & 1));
    }
    Err("READ_DECODE_FAILED: the audio clip did not contain WAV samples".into())
}

struct ChildOutput {
    stdout: Vec<u8>,
}
struct IsolatedInput {
    directory: tempfile::TempDir,
    file: Option<File>,
}

impl IsolatedInput {
    fn new(bytes: &[u8]) -> Result<Self, ReadError> {
        let directory = tempfile::Builder::new().prefix("morphz-read-").tempdir()?;
        // The child sees a deliberately content-neutral name and one authorized
        // input. Never hand it a workspace path, URL, inherited tokens, or shell.
        std::fs::write(directory.path().join("input"), bytes)?;
        Ok(Self {
            directory,
            file: None,
        })
    }
    fn from_file(file: &File, format: Format) -> Result<Self, ReadError> {
        #[cfg(not(target_os = "macos"))]
        let _ = format;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = file;
            Err(
                "READ_DECODER_UNAVAILABLE: this node does not provide the isolated native decoder"
                    .into(),
            )
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            let directory = tempfile::Builder::new().prefix("morphz-read-").tempdir()?;
            #[cfg(target_os = "macos")]
            if format == Format::Pdf {
                std::os::unix::fs::symlink("/dev/fd/0", directory.path().join("input"))?;
            }
            #[cfg(target_os = "linux")]
            std::os::unix::fs::symlink("/proc/self/fd/0", directory.path().join("input"))?;
            Ok(Self {
                directory,
                file: Some(file.try_clone()?),
            })
        }
    }
    fn av_source(&self) -> (&'static str, &'static str) {
        // macOS can deny reopening /dev/fd/0 for protected folders. FFmpeg's
        // fd: reads the inherited stdin directly and keeps regular files seekable.
        // Authorize just that protocol, never a second file or network resource.
        if cfg!(target_os = "macos") && self.file.is_some() {
            ("fd", "fd:")
        } else {
            ("file", "input")
        }
    }

    fn command(&self, tool: &str, args: &[&str], limit: usize) -> Result<ChildOutput, ReadError> {
        let binary = trusted_binary(tool)?;
        let cwd = std::fs::canonicalize(self.directory.path())?;
        let (launcher, prefix) = isolated_command(&cwd, &binary)?;
        let mut command = tokio::process::Command::new(launcher);
        command
            .args(prefix)
            .args(args)
            .current_dir(&cwd)
            .env_clear()
            .env("LC_ALL", "C")
            .stdin(match &self.file {
                Some(file) => {
                    use std::io::{Seek, SeekFrom};
                    let mut file = file.try_clone()?;
                    file.seek(SeekFrom::Start(0))?;
                    Stdio::from(file)
                }
                None => Stdio::null(),
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let run = async move {
            let mut child = command
                .spawn()
                .map_err(|_| "READ_DECODER_UNAVAILABLE: could not start the isolated decoder")?;
            let stdout = child.stdout.take().expect("configured");
            let stderr = child.stderr.take().expect("configured");
            let (stdout, stderr, status) =
                tokio::try_join!(bounded(stdout, limit), bounded(stderr, 64 * 1024), async {
                    Ok(child.wait().await?)
                })?;
            if !status.success() {
                let diagnostic = String::from_utf8_lossy(&stderr);
                #[cfg(test)]
                eprintln!("isolated {tool} exited {status}: {diagnostic}");
                if diagnostic.contains("sandbox-exec:") || diagnostic.contains("bwrap:") {
                    return Err(
                        "READ_DECODER_UNAVAILABLE: the decoder was not admitted by OS isolation"
                            .into(),
                    );
                }
                if diagnostic.contains("Error opening data file")
                    || diagnostic.contains("Failed loading language")
                {
                    return Err(
                        "READ_DECODER_UNAVAILABLE: OCR language pack is not installed".into(),
                    );
                }
                if diagnostic.contains("Incorrect password") {
                    return Err(
                        "READ_FORBIDDEN: encrypted PDF requires an authorized decrypted copy"
                            .into(),
                    );
                }
                if decoder_access_denied(&diagnostic) {
                    return Err(
                        "READ_FORBIDDEN: the operating system denied decoder access to the input"
                            .into(),
                    );
                }
                return Err(
                    "READ_DECODE_FAILED: the isolated decoder could not read the selected content"
                        .into(),
                );
            }
            Ok(ChildOutput { stdout })
        };
        tokio::runtime::Handle::current().block_on(async move {
            tokio::time::timeout(CHILD_DEADLINE, run)
                .await
                .map_err(|_| "READ_MEDIA_TIMEOUT: decoder deadline expired")?
        })
    }
}

fn decoder_access_denied(diagnostic: &str) -> bool {
    // Decoder subprocesses run with LC_ALL=C. Do not expose raw stderr.
    diagnostic.lines().any(|line| {
        let line = line.trim_end();
        line.ends_with(": Operation not permitted") || line.ends_with(": Permission denied")
    })
}

async fn bounded<R: AsyncRead + Unpin>(reader: R, limit: usize) -> Result<Vec<u8>, ReadError> {
    let mut result = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut result)
        .await?;
    if result.len() > limit {
        return Err("READ_OUTPUT_LIMIT: decoder output exceeds its byte budget".into());
    }
    Ok(result)
}

fn trusted_binary(name: &str) -> Result<PathBuf, ReadError> {
    [
        "/usr/bin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/opt/local/bin",
    ]
    .iter()
    .map(|base| Path::new(base).join(name))
    .find(|path| path.is_file())
    .and_then(|path| std::fs::canonicalize(path).ok())
    .ok_or_else(|| {
        format!("READ_DECODER_UNAVAILABLE: install {name} on this execution node").into()
    })
}

#[cfg(target_os = "macos")]
fn isolated_command(cwd: &Path, binary: &Path) -> Result<(PathBuf, Vec<OsString>), ReadError> {
    fn quote(path: &Path) -> Result<String, ReadError> {
        Ok(format!(
            "\"{}\"",
            path.to_str()
                .ok_or("READ_DECODER_UNAVAILABLE: non-Unicode decoder location")?
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
        ))
    }
    let bin = quote(binary)?;
    let cwd = quote(cwd)?;
    let profile = format!(
        r#"(version 1)
        (deny default)
        (allow signal (target self))
        (allow process-exec (literal {bin}))
        (allow sysctl-read)
        (allow file-read-metadata)
        (allow file-read-data (literal "/") (literal "/opt") (literal "/opt/homebrew")
         (literal "/usr") (literal "/usr/local") (literal "/private") (literal "/private/var"))
        (allow file-read* (literal {bin}) (subpath {cwd}) (subpath "/System") (subpath "/usr/lib")
         (subpath "/usr/share") (subpath "/Library/Fonts") (subpath "/private/var/db/dyld")
         (subpath "/private/var/db/DetachedSignatures")
         (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt") (subpath "/opt/homebrew/lib")
         (subpath "/opt/homebrew/share/tessdata")
         (subpath "/usr/local/Cellar") (subpath "/usr/local/opt") (subpath "/usr/local/lib")
         (subpath "/usr/local/share/tessdata") (subpath "/opt/local/lib"))
        (allow file-read* file-write* (literal "/dev/null"))
        (allow file-read* (literal "/dev/fd/0") (literal "/dev/urandom") (literal "/dev/random"))
        (allow mach-lookup
         (global-name "com.apple.system.notification_center")
         (global-name "com.apple.fonts")
         (global-name "com.apple.FontObjectsServer"))
        (deny network*)
    "#
    );
    Ok((
        PathBuf::from("/usr/bin/sandbox-exec"),
        vec!["-p".into(), profile.into(), binary.as_os_str().to_owned()],
    ))
}

#[cfg(target_os = "linux")]
fn isolated_command(cwd: &Path, binary: &Path) -> Result<(PathBuf, Vec<OsString>), ReadError> {
    let bwrap = trusted_binary("bwrap")?;
    if !binary.starts_with("/usr/bin") && !binary.starts_with("/usr/local/bin") {
        return Err(
            "READ_DECODER_UNAVAILABLE: decoder must be in a trusted Linux package location".into(),
        );
    }
    let mut args = [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--dir",
        "/etc",
        "--dir",
        "/var",
        "--dir",
        "/var/cache",
    ]
    .into_iter()
    .map(OsString::from)
    .collect::<Vec<_>>();
    for path in [
        "/usr",
        "/lib",
        "/lib64",
        "/etc/ld.so.cache",
        "/etc/fonts",
        "/var/cache/fontconfig",
    ] {
        if Path::new(path).exists() {
            args.extend(["--ro-bind", path, path].into_iter().map(OsString::from));
        }
    }
    args.extend(
        [
            OsStr::new("--ro-bind"),
            cwd.as_os_str(),
            OsStr::new("/read"),
            OsStr::new("--chdir"),
            OsStr::new("/read"),
            OsStr::new("--"),
            binary.as_os_str(),
        ]
        .map(OsStr::to_owned),
    );
    Ok((bwrap, args))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn isolated_command(_cwd: &Path, _binary: &Path) -> Result<(PathBuf, Vec<OsString>), ReadError> {
    Err("READ_DECODER_UNAVAILABLE: this node does not provide the isolated native decoder".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoder_access_errors_are_distinct_from_invalid_data() {
        assert!(decoder_access_denied("input: Operation not permitted\n"));
        assert!(decoder_access_denied(
            "Error opening input file input.\nError opening input files: Permission denied\n"
        ));
        assert!(!decoder_access_denied(
            "input: Invalid data found when processing input"
        ));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires locally installed, isolated FFmpeg decoders"]
    async fn blocked_decoder_input_is_not_reported_as_corrupt_media() {
        run_blocking(|| {
            let outside = tempfile::NamedTempFile::new()?;
            let directory = tempfile::tempdir()?;
            std::os::unix::fs::symlink(outside.path(), directory.path().join("input"))?;
            let denied = IsolatedInput {
                directory,
                file: None,
            };
            let error = probe(&denied, "wav").unwrap_err().to_string();
            assert!(error.starts_with("READ_FORBIDDEN:"), "{error}");
            let malformed = IsolatedInput::new(b"not a wave file")?;
            let error = probe(&malformed, "wav").unwrap_err().to_string();
            assert!(error.starts_with("READ_DECODE_FAILED:"), "{error}");
            Ok(())
        })
        .await
        .unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires locally installed, isolated FFmpeg decoders"]
    async fn local_av_needs_only_the_authorized_descriptor() {
        run_blocking(|| {
            // No input pathname exists. Seeking and re-probing must both use
            // the inherited descriptor, just as when macOS denies a reopen.
            let mut wav = b"RIFF\x64\x06\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x40\x06\0\0".to_vec();
            wav.resize(44 + 1600, 0);
            let mut file = tempfile::tempfile()?;
            std::io::Write::write_all(&mut file, &wav)?;
            let input = IsolatedInput::from_file(&file, Format::Audio)?;
            assert!(!input.directory.path().join("input").is_symlink());
            assert_eq!(input.av_source(), ("fd", "fd:"));
            assert_eq!(IsolatedInput::new(&wav)?.av_source(), ("file", "input"));
            let info = probe(&input, "wav")?;
            assert_eq!(duration_ms(&info), Some(100));
            let request = serde_json::from_value(json!({
                "path":"sample.wav","view":"clip","select":{"start_ms":25,"end_ms":75}
            }))?;
            let result = av(&ResourceRef::new("file", "sample.wav"), Format::Audio,
                &request, &input, "wav", wav.len() as u64, OUTPUT_MEDIA_BUDGET)?;
            assert_eq!(result.model_attachments[0].media_type, "audio/wav");
            let output: Value = serde_json::from_str(&result.text)?;
            assert_eq!(output["content"]["output_duration_ms"], 50);
            Ok(())
        }).await.unwrap();
    }
}
