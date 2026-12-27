use super::*;
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use serde_json::Value;
use std::io::{Cursor, Read, Seek, SeekFrom};
use zip::read::{ArchiveOffset, Config as ZipConfig};
use zip::ZipArchive;

const XML_BUDGET: usize = 4 * 1024 * 1024;
const ZIP_INDEX_BUDGET: usize = 16_384;
const ZIP_INDEX_BYTES: usize = 2 * 1024 * 1024;
const ZIP_EOCD_WINDOW: usize = 65_558;
const ZIP_IO_BUDGET: u64 = 8 * 1024 * 1024;
const PAGE_ROWS: usize = 50;

pub(super) fn read(
    reference: &ResourceRef,
    name: &str,
    kind: Format,
    request: &ReadRequest,
    bytes: &[u8],
    max_attachment: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if request.view == ReadView::Text
        && matches!(kind, Format::Csv | Format::Tsv | Format::Transcript)
    {
        request.select.only(&["offset", "limit"])?;
        return text_page(
            reference,
            std::str::from_utf8(bytes)?,
            &request.select,
            "text",
            Value::Null,
            request.result_chars,
        );
    }
    match kind {
        Format::Csv | Format::Tsv => csv_rows(reference, kind, request, bytes),
        Format::Transcript => {
            if !matches!(request.view, ReadView::Auto | ReadView::Transcript) {
                return Err("READ_UNSUPPORTED_VIEW: use transcript or text".into());
            }
            request
                .select
                .only(&["start_ms", "end_ms", "offset", "limit"])?;
            if bytes.len() > TEXT_BUDGET {
                return Err("READ_INPUT_LIMIT: subtitle input exceeds its text budget".into());
            }
            transcript(
                reference,
                std::str::from_utf8(bytes)?,
                &request.select,
                json!({"source":"subtitle_file"}),
            )
        }
        Format::Tar => read_tar(reference, name, request, bytes, max_attachment),
        _ => {
            let mut zip = open_zip(Cursor::new(bytes), bytes.len() as u64)?;
            match kind {
                Format::Zip => zip_entries(reference, request, &mut zip, max_attachment),
                Format::Docx => docx(reference, request, &mut zip),
                Format::Pptx => pptx(reference, request, &mut zip),
                Format::Xlsx => xlsx(reference, request, &mut zip),
                _ => unreachable!(),
            }
        }
    }
}

type Archive<'a> = ZipArchive<ZipReadBudget<Cursor<&'a [u8]>>>;

fn bounded_entry(mut file: impl Read, cap: usize) -> Result<Vec<u8>, ReadError> {
    let mut bytes = Vec::new();
    file.by_ref().take(cap as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > cap {
        return Err("READ_INPUT_LIMIT: decoded entry exceeds its input budget".into());
    }
    Ok(bytes)
}

fn zip_member<R: Read + Seek>(
    zip: &mut ZipArchive<R>,
    name: &str,
    cap: usize,
) -> Result<Vec<u8>, ReadError> {
    let file = zip.by_name(name)?;
    if !file.is_file() || file.is_symlink() || file.size() > cap as u64 {
        return Err("READ_INPUT_LIMIT: ZIP entry is not a bounded regular file".into());
    }
    bounded_entry(file, cap)
}

fn safe_member(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 1024
        && !name.starts_with('/')
        && !name.contains(['\\', ':', '\0'])
        && !name.chars().any(char::is_control)
        && name
            .trim_end_matches('/')
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".."))
}

fn entry_observation(
    reference: &ResourceRef,
    entry: &str,
    bytes: &[u8],
    selector: &ReadSelection,
    media_cap: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let format = format(entry, bytes, None);
    let parent = json!({"entry":entry,"size_bytes":bytes.len(),"sha256":digest(bytes)});
    let no_text_continuation = || -> Result<(), ReadError> {
        if selector.offset.unwrap_or(0) != 0 {
            return Err("READ_RANGE: this archive member has no text continuation".into());
        }
        Ok(())
    };
    if format == Format::Image {
        no_text_continuation()?;
        if bytes.len() > media_cap {
            return Err("READ_OUTPUT_LIMIT: archive image entry exceeds the media budget".into());
        }
        let (width, height) = super::media::image_dimensions(bytes)?;
        let mime = supported_image_media_type(bytes)
            .ok_or("READ_UNSUPPORTED_TYPE: unsupported archive image")?;
        return with_media(
            observation(
                reference,
                "entry",
                json!({"member":parent,"width":width,"height":height,"media_type":mime}),
                None,
            ),
            vec![attach(entry.into(), mime, bytes.to_vec())],
        );
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        if !bytes.contains(&0) {
            let offset = selector.offset.unwrap_or(0);
            let limit = selector.limit(8000, 12000);
            let (text, end, complete) = window(text, offset, limit)?;
            return result(observation(
                reference,
                "entry",
                json!({"member":parent,"text":text,"offset":offset,"end":end,"member_complete":complete}),
                (!complete).then(|| {
                    continuation(
                        reference,
                        "entries",
                        json!({"entry":entry,"offset":end,"limit":limit}),
                    )
                }),
            ));
        }
    }
    no_text_continuation()?;
    result(observation(
        reference,
        "entry",
        json!({"member":parent,"semantic_reader_available":false,"first_bytes_hex":hex(&bytes[..bytes.len().min(64)])}),
        None,
    ))
}

fn zip_entries<R: Read + Seek>(
    reference: &ResourceRef,
    request: &ReadRequest,
    zip: &mut ZipArchive<R>,
    max_attachment: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if request.view == ReadView::Metadata {
        request.select.only(&[])?;
        return result(observation(
            reference,
            "metadata",
            json!({"kind":"zip","entries":zip.len(),"available_views":["entries","bytes"]}),
            None,
        ));
    }
    if !matches!(request.view, ReadView::Entries | ReadView::Auto) {
        return Err("READ_UNSUPPORTED_VIEW: use entries for ZIP".into());
    }
    request.select.only(&["entry", "offset", "limit"])?;
    if let Some(name) = &request.select.entry {
        if !safe_member(name) {
            return Err("READ_INVALID_SELECTION: request one exact safe archive entry".into());
        }
        return entry_observation(
            reference,
            name,
            &zip_member(zip, name, OUTPUT_MEDIA_BUDGET)?,
            &request.select,
            max_attachment,
        );
    }
    let start = request.select.offset.unwrap_or(0);
    if start > zip.len() {
        return Err("READ_RANGE: archive offset is beyond the entry index".into());
    }
    let limit = request.select.limit(25, PAGE_ROWS);
    let mut index = start;
    let mut entries = Vec::new();
    let mut output = 0;
    while index < zip.len() && entries.len() < limit && index - start < 256 {
        let entry = zip.by_index_data(index)?;
        index += 1;
        let name = entry.name()?;
        if !safe_member(&name) || entry.is_symlink() {
            continue;
        }
        if output + name.len() > PAGE_BUDGET / 2 {
            index -= 1;
            break;
        }
        output += name.len();
        entries.push(json!({"name":name,"kind":if entry.is_dir(){"directory"}else{"file"},
            "size_bytes":entry.size(),"request":if entry.is_file(){Some(continuation(reference,"entries",json!({"entry":name})))}else{None}}));
    }
    result(observation(
        reference,
        "entries",
        json!({"entries":entries,"offset":start,"next_offset":index,"order":"archive_index"}),
        (index < zip.len())
            .then(|| continuation(reference, "entries", json!({"offset":index,"limit":limit}))),
    ))
}

pub(super) fn read_seekable_zip(
    reference: &ResourceRef,
    request: &ReadRequest,
    file: &std::fs::File,
    size: u64,
    max_attachment: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if size > 2 * 1024 * 1024 * 1024 {
        return Err("READ_INPUT_LIMIT: ZIP source exceeds the seekable archive size budget".into());
    }
    let mut archive = open_zip(file, size)?;
    zip_entries(reference, request, &mut archive, max_attachment)
}

struct ZipReadBudget<R> {
    input: R,
    remaining: u64,
}

impl<R: Read> Read for ZipReadBudget<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        if self.remaining == 0 {
            return Err(std::io::Error::other(
                "READ_INPUT_LIMIT: ZIP read budget reached",
            ));
        }
        let width = buffer.len().min(self.remaining as usize);
        let loaded = self.input.read(&mut buffer[..width])?;
        self.remaining -= loaded as u64;
        Ok(loaded)
    }
}

impl<R: Seek> Seek for ZipReadBudget<R> {
    fn seek(&mut self, position: SeekFrom) -> std::io::Result<u64> {
        self.input.seek(position)
    }
}

fn open_zip<R: Read + Seek>(
    mut input: R,
    size: u64,
) -> Result<ZipArchive<ZipReadBudget<R>>, ReadError> {
    let length = usize::try_from(size.min(ZIP_EOCD_WINDOW as u64))?;
    input.seek(SeekFrom::End(-(length as i64)))?;
    let mut tail = vec![0; length];
    input.read_exact(&mut tail)?;
    // The generic ZIP reader can scan from the beginning for alternate index
    // signatures. Learn one unambiguous, bounded index and pin its offset.
    let (start, count) = preflight_zip(&tail, size - length as u64)?;
    let archive = ZipArchive::with_config(
        ZipConfig {
            archive_offset: ArchiveOffset::Known(0),
        },
        ZipReadBudget {
            input,
            remaining: ZIP_IO_BUDGET - length as u64,
        },
    )?;
    if archive.len() != count || archive.central_directory_start() != start {
        return Err("READ_DECODE_FAILED: ZIP parser did not use the validated directory".into());
    }
    Ok(archive)
}

fn preflight_zip(tail: &[u8], base: u64) -> Result<(u64, usize), ReadError> {
    let mut candidates = tail
        .windows(4)
        .enumerate()
        .filter(|(at, v)| *v == b"PK\x05\x06" && tail.len() - at >= 22);
    let (at, _) = candidates
        .next()
        .ok_or("READ_DECODE_FAILED: ZIP directory record was not found")?;
    if candidates.next().is_some() {
        return Err("READ_DECODE_FAILED: ZIP directory marker is ambiguous".into());
    }
    let eocd = &tail[at..];
    let u16_at = |n| u16::from_le_bytes([eocd[n], eocd[n + 1]]) as usize;
    let count = u16_at(10);
    let length = u32::from_le_bytes(eocd[12..16].try_into()?) as usize;
    let start = u32::from_le_bytes(eocd[16..20].try_into()?) as u64;
    if u16_at(4) != 0
        || u16_at(6) != 0
        || u16_at(8) != count
        || count > ZIP_INDEX_BUDGET
        || length > ZIP_INDEX_BYTES
        || length < count * 46
        || start + length as u64 != base + at as u64
        || eocd.len() != 22 + u16_at(20)
    {
        return Err(
            "READ_INPUT_LIMIT: ZIP central index exceeds the supported single-disk archive budget"
                .into(),
        );
    }
    Ok((start, count))
}

fn valid_row_position(byte: u64, ordinal: usize) -> bool {
    // Limit unindexed skips, not the absolute row number of an indexed resume.
    // Each completed record consumes at least one byte.
    if byte == 0 {
        ordinal <= 250_000
    } else {
        ordinal > 0 && ordinal as u64 <= byte
    }
}

pub(super) fn read_seekable_rows(
    reference: &ResourceRef,
    kind: Format,
    request: &ReadRequest,
    mut file: &std::fs::File,
    size: u64,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    request
        .select
        .only(&["offset", "byte_offset", "limit", "columns"])?;
    let byte = request.select.byte_offset.unwrap_or(0);
    let ordinal = request.select.offset.unwrap_or(0);
    if byte > size || !valid_row_position(byte, ordinal) {
        return Err("READ_RANGE: use the returned row continuation".into());
    }
    if byte > 0 {
        file.seek(SeekFrom::Start(byte - 1))?;
        let mut boundary = [0; 1];
        file.read_exact(&mut boundary)?;
        if !matches!(boundary[0], b'\n' | b'\r') {
            return Err("READ_RANGE: row continuation is not at a record boundary".into());
        }
    } else {
        file.seek(SeekFrom::Start(0))?;
    }
    let delimiter = if kind == Format::Csv { b',' } else { b'\t' };
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delimiter)
        .from_reader(file.take((1024 * 1024 + 1).min(size - byte)));
    let limit = request.select.limit(25, PAGE_ROWS);
    let [a, b] = request.select.columns.unwrap_or([1, 32]);
    let mut record = csv::StringRecord::new();
    let mut rows = Vec::new();
    let mut used = 0;
    let mut index = if byte == 0 { 0 } else { ordinal };
    let next = loop {
        let where_at = byte + reader.position().byte();
        let loaded = reader.read_record(&mut record);
        let end = byte + reader.position().byte();
        let exhausted = end - byte > 1024 * 1024;
        if !exhausted && matches!(&loaded, Ok(false)) {
            break None;
        }
        if exhausted || rows.len() == limit {
            if rows.is_empty() {
                return Err(
                    "READ_INPUT_LIMIT: table row or unindexed offset exceeds the 1 MiB scan budget"
                        .into(),
                );
            }
            break Some((where_at, index));
        }
        loaded?;
        index += 1;
        if index <= ordinal {
            continue;
        }
        let values = record
            .iter()
            .skip(a - 1)
            .take(b - a + 1)
            .collect::<Vec<_>>();
        let width = serde_json::to_vec(&values)?.len();
        if width > PAGE_BUDGET / 2 {
            return Err("READ_OUTPUT_LIMIT: narrow the selected table columns".into());
        }
        if used + width > PAGE_BUDGET / 2 && !rows.is_empty() {
            break Some((where_at, index - 1));
        }
        used += width;
        rows.push(json!({"row":index,"values":values}));
    };
    if index < ordinal {
        return Err("READ_RANGE: the selected start row is beyond the table".into());
    }
    result(observation(
        reference,
        "rows",
        json!({"rows":rows,"columns":[a,b],"header_included_as_first_row":true}),
        next.map(|(byte, offset)| {
            continuation(
                reference,
                "rows",
                json!({"byte_offset":byte,"offset":offset,"limit":limit,"columns":[a,b]}),
            )
        }),
    ))
}

fn read_tar(
    reference: &ResourceRef,
    name: &str,
    request: &ReadRequest,
    bytes: &[u8],
    max_attachment: usize,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if request.view == ReadView::Metadata {
        request.select.only(&[])?;
        return result(observation(
            reference,
            "metadata",
            json!({"kind":"tar","size_bytes":bytes.len(),"available_views":["entries","bytes"]}),
            None,
        ));
    }
    if !matches!(request.view, ReadView::Auto | ReadView::Entries) {
        return Err("READ_UNSUPPORTED_VIEW: use entries for TAR".into());
    }
    request.select.only(&["entry", "offset", "limit"])?;
    let input: Box<dyn Read> = if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        Box::new(flate2::read::GzDecoder::new(bytes))
    } else {
        Box::new(bytes)
    };
    let mut tar = tar::Archive::new(input.take(INPUT_BUDGET as u64 + 1));
    let mut entries = Vec::new();
    let entry_name = request.select.entry.as_deref();
    let offset = if entry_name.is_some() {
        0
    } else {
        request.select.offset.unwrap_or(0)
    };
    if offset >= ZIP_INDEX_BUDGET {
        return Err("READ_INPUT_LIMIT: TAR scan offset exceeds its budget".into());
    }
    let mut index = 0;
    let mut next = None;
    let limit = request.select.limit(25, PAGE_ROWS);
    if entry_name.is_some_and(|name| !safe_member(name)) {
        return Err("READ_INVALID_SELECTION: request one exact safe archive entry".into());
    }
    let mut output = 0;
    for item in tar.entries()? {
        let mut item = item?;
        if index >= ZIP_INDEX_BUDGET
            || item.raw_file_position().saturating_add(item.size()) >= INPUT_BUDGET as u64
        {
            return Err(
                "READ_INPUT_LIMIT: TAR scan exceeded its entry or decompressed byte budget".into(),
            );
        }
        let old = index;
        index += 1;
        if entry_name.is_none() && old < offset {
            continue;
        }
        let kind = item.header().entry_type();
        if !kind.is_file() && !kind.is_dir() {
            continue;
        }
        let name = item.path()?.to_string_lossy().into_owned();
        if !safe_member(&name) {
            continue;
        }
        if let Some(expected) = entry_name {
            if name == expected && kind.is_file() {
                return entry_observation(
                    reference,
                    &name,
                    &bounded_entry(&mut item, OUTPUT_MEDIA_BUDGET)?,
                    &request.select,
                    max_attachment,
                );
            }
        } else {
            if entries.len() == limit || output + name.len() > PAGE_BUDGET / 2 {
                next = Some(old);
                break;
            }
            output += name.len();
            entries.push(json!({"name":name,"kind":if kind.is_dir(){"directory"}else{"file"},"size_bytes":item.size(),
                "request":if kind.is_file(){Some(continuation(reference,"entries",json!({"entry":name})))}else{None}}));
        }
    }
    if entry_name.is_some() {
        return Err("READ_NOT_FOUND: no regular entry matches this archive path".into());
    }
    if index < offset {
        return Err("READ_RANGE: TAR offset is beyond its entries".into());
    }
    result(observation(
        reference,
        "entries",
        json!({"entries":entries,"offset":offset,"order":"archive_index"}),
        next.map(|offset| {
            continuation(reference, "entries", json!({"offset":offset,"limit":limit}))
        }),
    ))
}

fn xml_attribute(event: &BytesStart<'_>, key: &[u8]) -> Result<Option<String>, ReadError> {
    for attr in event.attributes() {
        let attr = attr?;
        if attr.key.as_ref() == key {
            return Ok(Some(
                attr.normalized_value(quick_xml::XmlVersion::Implicit1_0)?
                    .into_owned(),
            ));
        }
    }
    Ok(None)
}

fn office_strings(
    bytes: &[u8],
    element: &[u8],
    offset: usize,
    count: usize,
) -> Result<(Vec<String>, bool), ReadError> {
    let mut parser = Reader::from_reader(bytes);
    let mut index = 0;
    let mut active = false;
    let mut visible = false;
    let mut text = String::new();
    let mut found = Vec::new();
    let mut used = 0;
    loop {
        match parser.read_event()? {
            Event::Start(e) if e.local_name().as_ref() == element => {
                if active {
                    return Err("READ_DECODE_FAILED: nested office text blocks".into());
                }
                active = true;
                visible = false;
                text.clear();
            }
            Event::Empty(e) if e.local_name().as_ref() == element => {
                if index >= offset {
                    if found.len() == count {
                        return Ok((found, true));
                    }
                    found.push(String::new());
                }
                index += 1;
            }
            Event::Start(e) if active && e.local_name().as_ref() == b"t" => visible = true,
            Event::End(e) if e.local_name().as_ref() == b"t" => visible = false,
            Event::Empty(e)
                if visible
                    && index >= offset
                    && matches!(e.local_name().as_ref(), b"tab" | b"br") =>
            {
                text.push(if e.local_name().as_ref() == b"br" {
                    '\n'
                } else {
                    '\t'
                });
            }
            Event::Text(e) if visible && index >= offset => text.push_str(&e.decode()?),
            Event::GeneralRef(e) if visible && index >= offset => {
                if let Some(ch) = e.resolve_char_ref()? {
                    text.push(ch);
                } else if let Some(s) = quick_xml::escape::resolve_xml_entity(&e.decode()?) {
                    text.push_str(s);
                } else {
                    return Err("READ_DECODE_FAILED: unknown XML entity".into());
                }
            }
            Event::End(e) if active && e.local_name().as_ref() == element => {
                if index >= offset {
                    if found.len() == count || used + text.len() > PAGE_BUDGET && !found.is_empty()
                    {
                        return Ok((found, true));
                    }
                    if text.len() > PAGE_BUDGET {
                        return Err("READ_OUTPUT_LIMIT: a document block exceeds the page; use a plain-text conversion for this block".into());
                    }
                    used += text.len();
                    found.push(std::mem::take(&mut text));
                }
                index += 1;
                active = false;
            }
            Event::DocType(_) => {
                return Err(
                    "READ_UNSUPPORTED_TYPE: XML document type declarations are not allowed".into(),
                )
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if index < offset {
        return Err("READ_RANGE: document block offset is beyond the content".into());
    }
    Ok((found, false))
}

fn docx(
    reference: &ResourceRef,
    request: &ReadRequest,
    zip: &mut Archive<'_>,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if request.view == ReadView::Metadata {
        request.select.only(&[])?;
        return result(observation(
            reference,
            "metadata",
            json!({"kind":"docx","available_views":["text","bytes"]}),
            None,
        ));
    }
    if !matches!(request.view, ReadView::Auto | ReadView::Text) {
        return Err("READ_UNSUPPORTED_VIEW: DOCX is read by paragraphs".into());
    }
    request.select.only(&["offset", "limit"])?;
    let offset = request.select.offset.unwrap_or(0);
    let limit = request.select.limit(15, 50);
    let bytes = zip_member(zip, "word/document.xml", XML_BUDGET)?;
    let (paragraphs, more) = office_strings(&bytes, b"p", offset, limit)?;
    let end = offset + paragraphs.len();
    result(observation(
        reference,
        "text",
        json!({"paragraphs":paragraphs,"start_paragraph":offset+1}),
        more.then(|| continuation(reference, "text", json!({"offset":end,"limit":limit}))),
    ))
}

fn rels(bytes: &[u8]) -> Result<std::collections::HashMap<String, String>, ReadError> {
    let mut parser = Reader::from_reader(bytes);
    let mut map = std::collections::HashMap::new();
    loop {
        match parser.read_event()? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"Relationship" => {
                if map.len() >= 1024 {
                    return Err("READ_INPUT_LIMIT: too many Office relationships".into());
                }
                if xml_attribute(&e, b"TargetMode")?.as_deref() == Some("External") {
                    continue;
                }
                if let (Some(id), Some(path)) =
                    (xml_attribute(&e, b"Id")?, xml_attribute(&e, b"Target")?)
                {
                    map.insert(id, path);
                }
            }
            Event::DocType(_) => {
                return Err(
                    "READ_UNSUPPORTED_TYPE: XML document type declarations are not allowed".into(),
                )
            }
            Event::Eof => return Ok(map),
            _ => {}
        }
    }
}

fn ordered_parts(
    zip: &mut Archive<'_>,
    base: &str,
    index: &str,
    element: &[u8],
) -> Result<Vec<(String, String)>, ReadError> {
    let bytes = zip_member(zip, &format!("{base}/{index}"), XML_BUDGET)?;
    let mut parser = Reader::from_reader(bytes.as_slice());
    let map = rels(&zip_member(
        zip,
        &format!("{base}/_rels/{index}.rels"),
        XML_BUDGET,
    )?)?;
    let part_prefix = if base == "xl" {
        "xl/worksheets/"
    } else {
        "ppt/slides/"
    };
    let mut parts = Vec::new();
    loop {
        match parser.read_event()? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == element => {
                if parts.len() == 512 {
                    return Err("READ_INPUT_LIMIT: too many workbook sheets or slides".into());
                }
                let id = xml_attribute(&e, b"r:id")?
                    .ok_or("READ_DECODE_FAILED: missing Office relationship ID")?;
                let target = map
                    .get(&id)
                    .ok_or("READ_DECODE_FAILED: missing or external Office part")?;
                let path = if let Some(absolute) = target.strip_prefix('/') {
                    absolute.to_owned()
                } else {
                    format!("{base}/{target}")
                };
                if !safe_member(&path) || !path.starts_with(part_prefix) {
                    return Err("READ_UNSUPPORTED_TYPE: invalid Office part path".into());
                }
                let name =
                    xml_attribute(&e, b"name")?.unwrap_or_else(|| (parts.len() + 1).to_string());
                if name.len() > 512 {
                    return Err("READ_INPUT_LIMIT: Office part name is too long".into());
                }
                parts.push((name, path));
            }
            Event::DocType(_) => {
                return Err(
                    "READ_UNSUPPORTED_TYPE: XML document type declarations are not allowed".into(),
                )
            }
            Event::Eof => return Ok(parts),
            _ => {}
        }
    }
}

fn pptx(
    reference: &ResourceRef,
    request: &ReadRequest,
    zip: &mut Archive<'_>,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let slides = ordered_parts(zip, "ppt", "presentation.xml", b"sldId")?;
    if request.view == ReadView::Metadata {
        request.select.only(&[])?;
        return result(observation(
            reference,
            "metadata",
            json!({"kind":"pptx","slides":slides.len(),"available_views":["text","bytes"]}),
            None,
        ));
    }
    if !matches!(request.view, ReadView::Auto | ReadView::Text) {
        return Err("READ_UNSUPPORTED_VIEW: PPTX is read by slide".into());
    }
    request.select.only(&["page", "offset", "limit"])?;
    let page = request.select.page.unwrap_or(1);
    let (_, path) = slides
        .get((page - 1) as usize)
        .ok_or("READ_RANGE: slide does not exist")?;
    let xml = zip_member(zip, path, XML_BUDGET)?;
    let offset = request.select.offset.unwrap_or(0);
    let limit = request.select.limit(20, 50);
    let (paragraphs, more) = office_strings(&xml, b"p", offset, limit)?;
    let next = if more {
        Some(continuation(
            reference,
            "text",
            json!({"page":page,"offset":offset+paragraphs.len(),"limit":limit}),
        ))
    } else if (page as usize) < slides.len() {
        Some(continuation(
            reference,
            "text",
            json!({"page":page+1,"limit":limit}),
        ))
    } else {
        None
    };
    result(observation(
        reference,
        "text",
        json!({"slide":page,"paragraphs":paragraphs,"start_paragraph":offset+1}),
        next,
    ))
}

fn csv_rows(
    reference: &ResourceRef,
    kind: Format,
    request: &ReadRequest,
    bytes: &[u8],
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if request.view == ReadView::Metadata {
        request.select.only(&[])?;
        return result(observation(
            reference,
            "metadata",
            json!({"kind":if kind==Format::Csv{"csv"}else{"tsv"},
            "size_bytes":bytes.len(),"available_views":["rows","text","bytes"]}),
            None,
        ));
    }
    if !matches!(request.view, ReadView::Auto | ReadView::Rows) {
        return Err("READ_UNSUPPORTED_VIEW: select rows or text".into());
    }
    request
        .select
        .only(&["offset", "byte_offset", "limit", "columns"])?;
    let delimiter = if kind == Format::Csv { b',' } else { b'\t' };
    let offset = request.select.offset.unwrap_or(0);
    let position = request.select.byte_offset.unwrap_or(0);
    if !valid_row_position(position, offset)
        || position > bytes.len() as u64
        || position > 0 && !matches!(bytes[(position - 1) as usize], b'\n' | b'\r')
    {
        return Err(
            "READ_RANGE: invalid table row continuation; use the returned next request".into(),
        );
    }
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delimiter)
        .from_reader(&bytes[position as usize..]);
    let limit = request.select.limit(25, PAGE_ROWS);
    let [a, b] = request.select.columns.unwrap_or([1, 32]);
    let mut rows = Vec::new();
    let mut record = csv::StringRecord::new();
    let mut inspected = 0;
    let mut used = 0;
    let mut next = None;
    loop {
        let start = reader.position().byte();
        if !reader.read_record(&mut record)? {
            break;
        }
        if position == 0 && inspected < offset {
            inspected += 1;
            continue;
        }
        let values = record
            .iter()
            .skip(a - 1)
            .take(b - a + 1)
            .collect::<Vec<_>>();
        let n = serde_json::to_vec(&values)?.len();
        if rows.len() == limit || (used + n > PAGE_BUDGET / 2 && !rows.is_empty()) {
            next = Some(continuation(
                reference,
                "rows",
                json!({"offset":offset+rows.len(),"byte_offset":position+start,
                "limit":limit,"columns":[a,b]}),
            ));
            break;
        }
        if n > PAGE_BUDGET / 2 {
            return Err(
                "READ_OUTPUT_LIMIT: narrow the table columns or read the original file by bytes"
                    .into(),
            );
        }
        used += n;
        rows.push(json!({"row":offset+rows.len()+1,"values":values}));
    }
    if position == 0 && inspected < offset {
        return Err("READ_RANGE: table row start is outside the resource".into());
    }
    result(observation(
        reference,
        "rows",
        json!({"rows":rows,"columns":[a,b],"header_included_as_first_row":true}),
        next,
    ))
}

fn letter_column(cell: &str) -> Option<usize> {
    let count = cell.bytes().take_while(u8::is_ascii_uppercase).count();
    if !(1..=3).contains(&count) || !cell[count..].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(
        cell.as_bytes()[..count]
            .iter()
            .fold(0, |n, b| n * 26 + (b - b'A' + 1) as usize),
    )
}

fn xlsx(
    reference: &ResourceRef,
    request: &ReadRequest,
    zip: &mut Archive<'_>,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    let sheets = ordered_parts(zip, "xl", "workbook.xml", b"sheet")?;
    if request.view == ReadView::Metadata {
        request.select.only(&["offset", "limit"])?;
        let start = request.select.offset.unwrap_or(0);
        let limit = request.select.limit(25, 50);
        let names = sheets
            .get(start..)
            .ok_or("READ_RANGE: workbook sheet offset outside the document")?
            .iter()
            .take(limit)
            .map(|(name, _)| name)
            .collect::<Vec<_>>();
        let end = start + names.len();
        return result(observation(
            reference,
            "metadata",
            json!({"kind":"xlsx","sheets":names,"total_sheets":sheets.len(),
            "available_views":["rows","metadata","bytes"]}),
            (end < sheets.len())
                .then(|| continuation(reference, "metadata", json!({"offset":end,"limit":limit}))),
        ));
    }
    if !matches!(request.view, ReadView::Auto | ReadView::Rows) {
        return Err("READ_UNSUPPORTED_VIEW: XLSX is read by sheet and row".into());
    }
    request
        .select
        .only(&["sheet", "offset", "limit", "columns"])?;
    let (sheet, path) = sheets
        .iter()
        .find(|(name, _)| request.select.sheet.as_ref().is_none_or(|s| name == s))
        .ok_or("READ_RANGE: worksheet was not found")?;
    let xml = zip_member(zip, path, XML_BUDGET)?;
    let shared = if zip.index_for_name("xl/sharedStrings.xml").is_some() {
        let xml = zip_member(zip, "xl/sharedStrings.xml", XML_BUDGET)?;
        // Keep the original index, including empty cells and rich-text runs.
        shared_strings(&xml)?
    } else {
        Vec::new()
    };
    let mut parser = Reader::from_reader(xml.as_slice());
    parser.config_mut().expand_empty_elements = true;
    let start = request
        .select
        .offset
        .unwrap_or(0)
        .checked_add(1)
        .ok_or("READ_RANGE: invalid worksheet row")?;
    if start > 1_048_576 {
        return Err("READ_RANGE: worksheet row exceeds XLSX coordinates".into());
    }
    let limit = request.select.limit(25, PAGE_ROWS);
    let [a, b] = request.select.columns.unwrap_or([1, 32]);
    let mut row_index = 0usize;
    let mut row = Vec::<Value>::new();
    let mut rows = Vec::<Value>::new();
    let mut column = None;
    let mut last_column = 0;
    let mut cell_type = String::new();
    let mut visible = false;
    let mut value = String::new();
    let mut used = 0;
    let mut next = None;
    loop {
        match parser.read_event()? {
            Event::Start(e) if e.local_name().as_ref() == b"row" => {
                let n = xml_attribute(&e, b"r")?
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(row_index + 1);
                if n <= row_index || n > 1_048_576 {
                    return Err("READ_DECODE_FAILED: out-of-order worksheet row".into());
                }
                row_index = n;
                row.clear();
                last_column = 0;
                if n >= start && rows.len() == limit {
                    next = Some(n - 1);
                    break;
                }
            }
            Event::Start(e) if e.local_name().as_ref() == b"c" => {
                let n = match xml_attribute(&e, b"r")? {
                    Some(address) => letter_column(&address)
                        .ok_or("READ_DECODE_FAILED: out-of-order worksheet row")?,
                    None => last_column + 1,
                };
                if n > 16_384 {
                    return Err("READ_RANGE: worksheet row exceeds XLSX coordinates".into());
                }
                last_column = n;
                column = Some(n);
                cell_type = xml_attribute(&e, b"t")?.unwrap_or_default();
                value.clear();
            }
            Event::Start(e) if matches!(e.local_name().as_ref(), b"v" | b"t") => visible = true,
            Event::End(e) if matches!(e.local_name().as_ref(), b"v" | b"t") => visible = false,
            Event::Text(e)
                if visible
                    && row_index >= start
                    && column.is_some_and(|n| (a..=b).contains(&n)) =>
            {
                value.push_str(&e.decode()?)
            }
            Event::GeneralRef(e)
                if visible
                    && row_index >= start
                    && column.is_some_and(|n| (a..=b).contains(&n)) =>
            {
                if let Some(c) = e.resolve_char_ref()? {
                    value.push(c);
                } else if let Some(s) = quick_xml::escape::resolve_xml_entity(&e.decode()?) {
                    value.push_str(s);
                } else {
                    return Err("READ_DECODE_FAILED: unknown worksheet entity".into());
                }
            }
            Event::End(e) if e.local_name().as_ref() == b"c" => {
                if row_index >= start {
                    if let Some(n) = column.filter(|n| (a..=b).contains(n)) {
                        let pos = n - a;
                        if row.len() <= pos {
                            row.resize(pos + 1, Value::Null);
                        }
                        row[pos] = match cell_type.as_str() {
                            _ if value.is_empty() => Value::Null,
                            "s" => json!(shared
                                .get(value.parse::<usize>()?)
                                .ok_or("READ_DECODE_FAILED: shared string index is missing")?),
                            "b" => json!(value == "1"),
                            "" | "n" => value
                                .parse::<serde_json::Number>()
                                .map(Value::Number)
                                .unwrap_or_else(|_| json!(value)),
                            _ => json!(value),
                        };
                    }
                }
                column = None;
            }
            Event::End(e) if e.local_name().as_ref() == b"row" && row_index >= start => {
                let n = serde_json::to_vec(&row)?.len();
                if used + n > PAGE_BUDGET / 2 && !rows.is_empty() {
                    next = Some(row_index - 1);
                    break;
                }
                if n > PAGE_BUDGET / 2 {
                    return Err("READ_OUTPUT_LIMIT: narrow the worksheet columns".into());
                }
                used += n;
                rows.push(json!({"row":row_index,"values":row}));
            }
            Event::DocType(_) => {
                return Err(
                    "READ_UNSUPPORTED_TYPE: XML document type declarations are not allowed".into(),
                )
            }
            Event::Eof => break,
            _ => {}
        }
    }
    result(observation(
        reference,
        "rows",
        json!({"sheet":sheet,"columns":[a,b],"rows":rows,"formulas_evaluated":false}),
        next.map(|offset| {
            continuation(
                reference,
                "rows",
                json!({"sheet":sheet,"offset":offset,"columns":[a,b],"limit":limit}),
            )
        }),
    ))
}

fn shared_strings(bytes: &[u8]) -> Result<Vec<String>, ReadError> {
    let mut parser = Reader::from_reader(bytes);
    let mut strings = Vec::new();
    let mut text = String::new();
    let mut visible = false;
    loop {
        match parser.read_event()? {
            Event::Start(e) if e.local_name().as_ref() == b"si" => text.clear(),
            Event::Start(e) if e.local_name().as_ref() == b"t" => visible = true,
            Event::End(e) if e.local_name().as_ref() == b"t" => visible = false,
            Event::Text(e) if visible => text.push_str(&e.decode()?),
            Event::GeneralRef(e) if visible => {
                if let Some(c) = e.resolve_char_ref()? {
                    text.push(c);
                } else if let Some(s) = quick_xml::escape::resolve_xml_entity(&e.decode()?) {
                    text.push_str(s);
                } else {
                    return Err("READ_DECODE_FAILED: unknown shared-string entity".into());
                }
            }
            Event::Empty(e) if e.local_name().as_ref() == b"si" => {
                if strings.len() >= 60_000 {
                    return Err(
                        "READ_INPUT_LIMIT: workbook shared-string dictionary is too large".into(),
                    );
                }
                strings.push(String::new());
            }
            Event::End(e) if e.local_name().as_ref() == b"si" => {
                if strings.len() >= 60_000 || text.len() > PAGE_BUDGET {
                    return Err(
                        "READ_INPUT_LIMIT: workbook shared-string dictionary is too large".into(),
                    );
                }
                strings.push(std::mem::take(&mut text));
            }
            Event::DocType(_) => {
                return Err(
                    "READ_UNSUPPORTED_TYPE: XML document type declarations are not allowed".into(),
                )
            }
            Event::Eof => return Ok(strings),
            _ => {}
        }
    }
}

fn cue_time(text: &str) -> Option<u64> {
    let text = text.split_whitespace().next()?;
    let (clock, ms) = text.rsplit_once(['.', ','])?;
    if ms.len() != 3 {
        return None;
    }
    let ms = ms.parse::<u64>().ok()?;
    let mut clock = clock.rsplit(':');
    let seconds = clock.next()?.parse::<u64>().ok()?;
    let minutes = clock.next()?.parse::<u64>().ok()?;
    let hours = clock
        .next()
        .map(str::parse::<u64>)
        .transpose()
        .ok()?
        .unwrap_or(0);
    if clock.next().is_some() || seconds >= 60 || minutes >= 60 || hours > 240 {
        return None;
    }
    Some(((hours * 60 + minutes) * 60 + seconds) * 1000 + ms)
}

pub(super) fn transcript(
    reference: &ResourceRef,
    raw: &str,
    select: &ReadSelection,
    source: Value,
) -> Result<Box<ToolExecutionResult>, ReadError> {
    if select
        .start_ms
        .zip(select.end_ms)
        .is_some_and(|(a, b)| a >= b)
    {
        return Err("READ_RANGE: the subtitle window is empty".into());
    }
    let text = raw.replace("\r\n", "\n");
    let start = select.offset.unwrap_or(0);
    let limit = select.limit(25, 50);
    let mut cues = Vec::new();
    let mut inspected = 0;
    let mut parsed = 0;
    let mut bytes = 0;
    let mut next = None;
    for block in text.split("\n\n") {
        let mut lines = block.lines();
        let Some(timing) = lines.by_ref().take(2).find(|line| line.contains(" --> ")) else {
            continue;
        };
        let Some((a, b)) = timing.split_once(" --> ") else {
            continue;
        };
        let Some((a, b)) = cue_time(a).zip(cue_time(b)).filter(|(a, b)| a < b) else {
            continue;
        };
        parsed += 1;
        if select.start_ms.is_some_and(|min| b <= min) || select.end_ms.is_some_and(|max| a >= max)
        {
            continue;
        }
        if inspected < start {
            inspected += 1;
            continue;
        }
        let body = lines.collect::<Vec<_>>().join("\n");
        if cues.len() == limit || bytes + body.len() > PAGE_BUDGET / 2 && !cues.is_empty() {
            next = Some(start + cues.len());
            break;
        }
        if body.len() > PAGE_BUDGET / 2 {
            return Err("READ_OUTPUT_LIMIT: subtitle cue exceeds the text budget".into());
        }
        bytes += body.len();
        cues.push(json!({"start_ms":a,"end_ms":b,"text":body}));
    }
    if parsed == 0 {
        return Err("READ_NO_TRANSCRIPT: no recognized timed subtitle cues".into());
    }
    let continuation = next.map(|offset| {
        let mut selectors = serde_json::to_value(select).expect("selectors are JSON");
        selectors["offset"] = json!(offset);
        continuation(reference, "transcript", selectors)
    });
    result(observation(
        reference,
        "transcript",
        json!({"cues":cues,"provenance":source,"generated":false}),
        continuation,
    ))
}

#[cfg(test)]
mod zip_read_tests {
    use super::*;
    use std::io::Write as _;

    #[test]
    fn large_zip_lists_and_reads_small_members_without_scanning_the_payload() {
        let mut file = tempfile::tempfile().unwrap();
        let mut writer = zip::ZipWriter::new(&mut file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer.start_file("large.bin", options).unwrap();
        let megabyte = vec![7; 1024 * 1024];
        for _ in 0..40 {
            writer.write_all(&megabyte).unwrap();
        }
        writer.start_file("evidence.txt", options).unwrap();
        writer.write_all(b"pinpoint").unwrap();
        writer.finish().unwrap();
        let size = file.metadata().unwrap().len();
        assert!(size > INPUT_BUDGET as u64);
        let mut archive = open_zip(&file, size).unwrap();
        assert_eq!(archive.by_index_data(0).unwrap().size(), 40 * 1024 * 1024);
        assert_eq!(
            zip_member(&mut archive, "evidence.txt", 100).unwrap(),
            b"pinpoint"
        );
        assert!(ZIP_IO_BUDGET - archive.into_inner().remaining < 256 * 1024);
    }
}
