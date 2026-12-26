use super::{http, WebReadError, MAX_BODY_BYTES, MAX_URL_BYTES};
use dom_smoothie::{dom_query::Document, Config, Readability, TextMode};
use encoding_rs::{Encoding, UTF_8};
use flate2::read::MultiGzDecoder;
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
    gzip: bool,
) -> Result<Extracted, WebReadError> {
    let bytes = decode_body(bytes, gzip, MAX_BODY_BYTES)?;
    extract_decoded(bytes, media, final_url)
}

pub(super) fn decode_body(
    bytes: Vec<u8>,
    gzip: bool,
    budget: usize,
) -> Result<Vec<u8>, WebReadError> {
    if gzip {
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
    } else if bytes.len() > budget {
        Err(http::BODY_LIMIT)
    } else {
        Ok(bytes)
    }
}

fn extract_decoded(
    bytes: Vec<u8>,
    media: &mime::Mime,
    final_url: &Url,
) -> Result<Extracted, WebReadError> {
    let is_html = matches!(media.essence_str(), "text/html" | "application/xhtml+xml");
    let declared = media
        .get_param(mime::CHARSET)
        .map(|value| value.as_str().as_bytes())
        .and_then(Encoding::for_label);
    let encoding = declared
        .or_else(|| is_html.then(|| html_charset(&bytes)).flatten())
        .unwrap_or(UTF_8);
    // BOM takes precedence, and an undecodable body is not successful text.
    let (decoded, _, invalid) = encoding.decode(&bytes);
    if decoded.len() > MAX_DECODED_BYTES {
        return Err(http::BODY_LIMIT);
    }
    if invalid || decoded.contains('\0') {
        return Err(WebReadError::new(
            "WEB_READ_INVALID_TEXT",
            "The body is not readable in its declared text encoding.",
        ));
    }
    if !is_html {
        let body = decoded.into_owned();
        if body.trim().is_empty() {
            return Err(NO_CONTENT);
        }
        let boundaries = body.match_indices('\n').map(|(i, _)| i + 1).collect();
        return Ok(Extracted {
            body,
            markdown: false,
            title: None,
            author: None,
            published_at: None,
            boundaries,
        });
    }
    extract_html(&decoded, final_url)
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
            "Headings are available only on extracted public HTML.",
        ));
    }
    let mut found = None;
    let mut active = None;
    let mut end = extracted.body.len();
    for (event, range) in Parser::new(&extracted.body).into_offset_iter() {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                if found.is_some_and(|(_, rank)| level <= rank) && end == extracted.body.len() {
                    end = range.start;
                }
                active = Some((range.start, level, String::new()));
            }
            Event::Text(text) | Event::Code(text) if active.is_some() => {
                active.as_mut().unwrap().2.push_str(&text)
            }
            Event::End(pulldown_cmark::TagEnd::Heading(_)) => {
                if let Some((start, level, title)) = active.take() {
                    if title.trim() == heading.trim() {
                        if found.is_some() {
                            return Err(WebReadError::new(
                                "WEB_READ_HEADING_AMBIGUOUS",
                                "The heading matches more than one section.",
                            ));
                        }
                        found = Some((start, level));
                    }
                }
            }
            _ => {}
        }
    }
    let (start, _) = found.ok_or(WebReadError::new(
        "WEB_READ_HEADING_NOT_FOUND",
        "No extracted heading exactly matches the requested section.",
    ))?;
    extracted.body = extracted.body[start..end].trim().to_owned();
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
    let (body, title, author, published_at) = if structural.nodes().len() == 1
        && !structural.select("pre, table").nodes().is_empty()
    {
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
        let mut reader = Readability::with_document(doc, Some(final_url.as_str()), Some(config))
            .map_err(|_| NO_CONTENT)?;
        let article = reader.parse().map_err(|_| NO_CONTENT)?;
        (
            article.text_content.to_string(),
            article.title,
            article.byline,
            article.published_time,
        )
    };
    let body = body.trim().to_owned();
    let has_content = Parser::new(&body).any(|event| {
        matches!(event, Event::Text(ref value) | Event::Code(ref value) if !value.trim().is_empty())
    });
    if !has_content || is_shell_text(&body) {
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
