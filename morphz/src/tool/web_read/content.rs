use super::{http, WebReadError, MAX_BODY_BYTES, MAX_URL_BYTES};
use dom_smoothie::{dom_query::Document, Config, Readability, TextMode};
use encoding_rs::{Encoding, UTF_8};
use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};
use pulldown_cmark::{Event, Options, Parser, Tag};
use reqwest::Url;
use std::io::Read;

const MAX_DOM_NODES: usize = 100_000;
const MAX_DOM_DEPTH: usize = 192;
const MAX_DECODED_BYTES: usize = 3 * MAX_BODY_BYTES;
const MAX_EXTRACTED_BYTES: usize = 2 * MAX_BODY_BYTES;
const NO_CONTENT: WebReadError = WebReadError::new(
    "WEB_READ_NO_CONTENT",
    "No readable public body was found. The URL may need a browser or user interaction.",
);

pub(super) struct Extracted {
    pub body: String,
    pub markdown: bool,
    pub title: Option<String>,
    pub author: Option<String>,
    pub published_at: Option<String>,
    pub boundaries: Vec<usize>,
}

pub(super) fn extract(
    bytes: Vec<u8>,
    media: &mime::Mime,
    final_url: &Url,
    encoding: http::ContentEncoding,
) -> Result<Extracted, WebReadError> {
    let bytes = decode_body(bytes, encoding, MAX_BODY_BYTES)?;
    extract_decoded(bytes, media, final_url)
}

pub(super) fn decode_body(
    bytes: Vec<u8>,
    encoding: http::ContentEncoding,
    budget: usize,
) -> Result<Vec<u8>, WebReadError> {
    match encoding {
        http::ContentEncoding::Identity => {
            if bytes.len() > budget {
                Err(http::BODY_LIMIT)
            } else {
                Ok(bytes)
            }
        }
        http::ContentEncoding::Gzip => {
            let mut decoded = Vec::new();
            MultiGzDecoder::new(bytes.as_slice())
                .take((budget + 1) as u64)
                .read_to_end(&mut decoded)
                .map_err(|_| {
                    WebReadError::new(
                        "WEB_READ_INVALID_ENCODING",
                        "The gzip response could not be decoded.",
                    )
                })?;
            if decoded.len() > budget {
                return Err(http::BODY_LIMIT);
            }
            Ok(decoded)
        }
        http::ContentEncoding::Deflate => {
            let mut decoded = Vec::new();
            let zlib_res = ZlibDecoder::new(bytes.as_slice())
                .take((budget + 1) as u64)
                .read_to_end(&mut decoded);
            if zlib_res.is_err() {
                decoded.clear();
                DeflateDecoder::new(bytes.as_slice())
                    .take((budget + 1) as u64)
                    .read_to_end(&mut decoded)
                    .map_err(|_| {
                        WebReadError::new(
                            "WEB_READ_INVALID_ENCODING",
                            "The deflate response could not be decoded.",
                        )
                    })?;
            }
            if decoded.len() > budget {
                return Err(http::BODY_LIMIT);
            }
            Ok(decoded)
        }
    }
}

fn is_markdown_source(media: &mime::Mime, final_url: &Url) -> bool {
    let essence = media.essence_str();
    if essence == "text/markdown" {
        return true;
    }
    if essence == "text/plain" {
        let path = final_url.path().to_ascii_lowercase();
        return path.ends_with(".md") || path.ends_with(".markdown");
    }
    false
}

fn decode_text_tolerant(
    bytes: &[u8],
    is_html: bool,
    media: &mime::Mime,
) -> Result<String, WebReadError> {
    let declared = media
        .get_param(mime::CHARSET)
        .map(|value| value.as_str().as_bytes())
        .and_then(Encoding::for_label);
    let html_declared = if declared.is_none() && is_html {
        html_charset(bytes)
    } else {
        None
    };
    let explicit = declared.or(html_declared);
    let encoding = explicit.unwrap_or(UTF_8);
    // BOM takes precedence, and an undecodable body is not successful text.
    let (decoded, _, invalid) = encoding.decode(bytes);
    if decoded.len() > MAX_DECODED_BYTES {
        return Err(http::BODY_LIMIT);
    }
    if !invalid && !decoded.contains('\0') {
        return Ok(decoded.into_owned());
    }
    if explicit.is_none() && !bytes.contains(&0) {
        let (gb_decoded, _, gb_invalid) = encoding_rs::GB18030.decode(bytes);
        if gb_decoded.len() <= MAX_DECODED_BYTES && !gb_invalid && !gb_decoded.contains('\0') {
            return Ok(gb_decoded.into_owned());
        }
        let total_chars = decoded.chars().count();
        let bad_chars = decoded.chars().filter(|&ch| ch == '\u{FFFD}').count();
        if total_chars > 0 && bad_chars.saturating_mul(50) <= total_chars && !decoded.contains('\0')
        {
            return Ok(decoded.into_owned());
        }
    }
    Err(WebReadError::new(
        "WEB_READ_INVALID_TEXT",
        "The body is not readable in its declared text encoding.",
    ))
}

fn extract_decoded(
    bytes: Vec<u8>,
    media: &mime::Mime,
    final_url: &Url,
) -> Result<Extracted, WebReadError> {
    let is_html = matches!(media.essence_str(), "text/html" | "application/xhtml+xml");
    let decoded = decode_text_tolerant(&bytes, is_html, media)?;
    if !is_html {
        if decoded.trim().is_empty() {
            return Err(NO_CONTENT);
        }
        let is_markdown = is_markdown_source(media, final_url);
        let boundaries = if is_markdown {
            markdown_boundaries(&decoded)
        } else {
            decoded.match_indices('\n').map(|(i, _)| i + 1).collect()
        };
        return Ok(Extracted {
            body: decoded,
            markdown: is_markdown,
            title: None,
            author: None,
            published_at: None,
            boundaries,
        });
    }
    extract_html(&decoded, final_url)
}

fn normalize_heading_key(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub(super) fn section(
    mut extracted: Extracted,
    heading: Option<&str>,
) -> Result<Extracted, WebReadError> {
    let Some(heading) = heading else {
        return Ok(extracted);
    };
    if !extracted.markdown || heading.trim().is_empty() {
        return Err(WebReadError::new(
            "WEB_READ_HEADING_UNAVAILABLE",
            "Headings are available only on extracted HTML or Markdown documents.",
        ));
    }
    let mut headings: Vec<(usize, pulldown_cmark::HeadingLevel, String)> = Vec::new();
    let mut active = None;
    for (event, range) in Parser::new(&extracted.body).into_offset_iter() {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                active = Some((range.start, level, String::new()));
            }
            Event::Text(text) | Event::Code(text) if active.is_some() => {
                active.as_mut().unwrap().2.push_str(&text)
            }
            Event::End(pulldown_cmark::TagEnd::Heading(_)) => {
                if let Some(entry) = active.take() {
                    headings.push(entry);
                }
            }
            _ => {}
        }
    }
    let wanted_exact = heading.trim();
    let exact: Vec<usize> = headings
        .iter()
        .enumerate()
        .filter_map(|(i, (_, _, title))| (title.trim() == wanted_exact).then_some(i))
        .collect();
    let matches = if !exact.is_empty() {
        exact
    } else {
        let wanted_norm = normalize_heading_key(wanted_exact);
        headings
            .iter()
            .enumerate()
            .filter_map(|(i, (_, _, title))| {
                (normalize_heading_key(title) == wanted_norm).then_some(i)
            })
            .collect()
    };
    if matches.len() > 1 {
        return Err(WebReadError::new(
            "WEB_READ_HEADING_AMBIGUOUS",
            "The heading matches more than one section.",
        ));
    }
    let &match_index = matches.first().ok_or(WebReadError::new(
        "WEB_READ_HEADING_NOT_FOUND",
        "No extracted heading matches the requested section.",
    ))?;
    let (start, rank, _) = &headings[match_index];
    let end = headings
        .iter()
        .skip(match_index + 1)
        .find(|(_, level, _)| level <= rank)
        .map_or(extracted.body.len(), |(pos, _, _)| *pos);
    extracted.body = extracted.body[*start..end].trim().to_owned();
    extracted.boundaries = markdown_boundaries(&extracted.body);
    Ok(extracted)
}

fn html_charset(bytes: &[u8]) -> Option<&'static Encoding> {
    // Head metadata is ASCII even when the page body uses a legacy charset.
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4_096)]);
    let doc = Document::from(head.as_ref());
    doc.select("meta[charset], meta[http-equiv]")
        .nodes()
        .iter()
        .find_map(|node| {
            if let Some(label) = node.attr("charset") {
                return Encoding::for_label(label.as_bytes());
            }
            if !node
                .attr("http-equiv")
                .is_some_and(|value| value.eq_ignore_ascii_case("content-type"))
            {
                return None;
            }
            let media: mime::Mime = node.attr("content")?.parse().ok()?;
            Encoding::for_label(media.get_param(mime::CHARSET)?.as_str().as_bytes())
        })
}

fn check_dom_budget(doc: &Document) -> Result<(), WebReadError> {
    let mut stack = vec![(doc.root(), 0)];
    let mut visited = 1;
    while let Some((node, depth)) = stack.pop() {
        for child in node.children_it(false) {
            visited += 1;
            if visited > MAX_DOM_NODES || depth >= MAX_DOM_DEPTH {
                return Err(WebReadError::new(
                    "WEB_READ_LIMIT",
                    "The HTML exceeds the parser's node or nesting budget.",
                ));
            }
            stack.push((child, depth + 1));
        }
    }
    Ok(())
}

fn extract_html(html: &str, final_url: &Url) -> Result<Extracted, WebReadError> {
    let doc = Document::from(html);
    check_dom_budget(&doc)?;
    let title = doc.select_single("title").text().to_lowercase();
    if title.trim().contains("just a moment")
        || matches!(
            title.trim(),
            "attention required! | cloudflare"
                | "access denied"
                | "verify you are human"
                | "安全验证"
                | "访问验证"
        )
        || !doc
            .select("#challenge-form, #challenge-running")
            .nodes()
            .is_empty()
    {
        return Err(WebReadError::new(
            "WEB_READ_ACCESS_DENIED",
            "The site returned a verification or access-denied page.",
        ));
    }
    let has_password = !doc.select("input[type=password]").nodes().is_empty();
    let has_visible_article = doc
        .select("article p, main p, [role=main] p")
        .nodes()
        .iter()
        .any(|node| node.text().trim().chars().take(48).count() == 48);
    let title_is_login = ["sign in", "log in", "login", "登录", "登入"]
        .iter()
        .any(|label| title.trim().starts_with(label));
    if (has_password && !has_visible_article) || (title_is_login && !has_visible_article) {
        return Err(WebReadError::new(
            "WEB_READ_LOGIN_REQUIRED",
            "The site returned a login page.",
        ));
    }
    // Remove chrome and active content before extraction. The result is data,
    // and the parser never opens the remaining resource references.
    doc.select("base, nav, [role=navigation], aside, footer, form, input, button, iframe, object, embed, template, noscript, svg, canvas, video, audio, img, [hidden], [aria-hidden=true]").remove();
    let links = doc.select("a[href]");
    for node in links.nodes() {
        let href = node
            .attr("href")
            .and_then(|value| {
                (value.len() <= MAX_URL_BYTES && !value.chars().any(char::is_control))
                    .then(|| final_url.join(&value).ok())
                    .flatten()
            })
            .filter(|url| http::validate_url(url).is_ok());
        match href {
            Some(url) => node.set_attr("href", url.as_str()),
            None => node.remove_attr("href"),
        }
    }

    let fallback_title = doc.select_single("title").text().trim().to_owned();
    let fallback_body_md = doc
        .select("body")
        .nodes()
        .first()
        .map(|node| node.md(Some(&["script", "style"])).to_string())
        .unwrap_or_default()
        .trim()
        .to_owned();

    let config = Config {
        max_elements_to_parse: MAX_DOM_NODES,
        strict_visibility: true,
        text_mode: TextMode::Markdown,
        ..Config::default()
    };
    let structural = doc.select("main, [role=main]");
    // Documentation is often a directly authored <main> with short parameter
    // paragraphs and tables. Prefer that explicit content root over article
    // scoring, which can mistake compact reference sections for page chrome.
    let (mut body, mut title, author, published_at) =
        if structural.nodes().len() == 1 && !structural.select("pre, table").nodes().is_empty() {
            let markdown = structural.nodes()[0]
                .md(Some(&["script", "style"]))
                .to_string();
            let reader = Readability::with_document(doc, Some(final_url.as_str()), Some(config))
                .map_err(|_| NO_CONTENT)?;
            let metadata = reader.get_article_metadata(None);
            let title = if metadata.title.trim().is_empty() {
                reader.get_article_title().to_string()
            } else {
                metadata.title
            };
            (markdown, title, metadata.byline, metadata.published_time)
        } else {
            match Readability::with_document(doc, Some(final_url.as_str()), Some(config))
                .and_then(|mut reader| reader.parse())
            {
                Ok(article) => (
                    article.text_content.to_string(),
                    article.title,
                    article.byline,
                    article.published_time,
                ),
                Err(_) => (fallback_body_md.clone(), fallback_title.clone(), None, None),
            }
        };
    body = body.trim().to_owned();
    let has_readable_text = |text: &str| {
        Parser::new(text).any(|event| {
            matches!(event, Event::Text(ref value) | Event::Code(ref value) if !value.trim().is_empty())
        }) && !is_shell_text(text)
    };
    if !has_readable_text(&body) && has_readable_text(&fallback_body_md) {
        body = fallback_body_md;
        if title.trim().is_empty() {
            title = fallback_title;
        }
    }
    if !has_readable_text(&body) {
        return Err(NO_CONTENT);
    }
    if body.len() > MAX_EXTRACTED_BYTES {
        return Err(WebReadError::new(
            "WEB_READ_LIMIT",
            "The extracted article exceeds the content budget.",
        ));
    }
    let boundaries = markdown_boundaries(&body);
    Ok(Extracted {
        body,
        markdown: true,
        title: metadata_field(&title),
        author: author.as_deref().and_then(metadata_field),
        published_at: published_at.as_deref().and_then(metadata_field),
        boundaries,
    })
}

fn is_shell_text(body: &str) -> bool {
    let normalized = body
        .trim_matches(|ch: char| !ch.is_alphanumeric())
        .to_lowercase();
    matches!(
        normalized.as_str(),
        "loading"
            | "加载中"
            | "enable javascript to continue"
            | "you need to enable javascript to run this app"
    )
}

fn metadata_field(raw: &str) -> Option<String> {
    let value: String = raw
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(384)
        .collect();
    (!value.is_empty()).then_some(value)
}

fn markdown_boundaries(body: &str) -> Vec<usize> {
    let mut depth = 0;
    let mut boundaries = Vec::new();
    for (event, range) in Parser::new_ext(body, Options::ENABLE_TABLES).into_offset_iter() {
        match event {
            Event::Start(tag) => {
                if depth == 0 && matches!(tag, Tag::Heading { .. }) && range.start != 0 {
                    boundaries.push(range.start);
                }
                depth += 1;
            }
            Event::End(_) => {
                depth -= 1;
                if depth == 0 {
                    boundaries.push(range.end);
                }
            }
            _ if depth == 0 => boundaries.push(range.end),
            _ => {}
        }
    }
    boundaries.sort_unstable();
    boundaries.dedup();
    boundaries
}
