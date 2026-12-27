//! The anonymous, Runtime-owned source for the native `read` tool.

mod content;
mod http;

use super::filesystem::{READ_TEXT_DEFAULT_CHARS, READ_TEXT_MAX_CHARS};
use super::resource_read::{self, ReadRequest, ReadView, ResourceRef};
use crate::permission::ApprovalContext;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use reqwest::Url;
use serde::Serialize;
use sha2::Sha256;
use std::collections::VecDeque;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

pub(crate) const CAPABILITY: &str = "read_url";
pub(super) const MAX_URL_BYTES: usize = 4_096;
pub(super) const MAX_CURSOR_BYTES: usize = 160;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_PAGE_BYTES: usize = 48 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(120);
const CLIENT_TTL: Duration = Duration::from_secs(300);
const SNAPSHOT_TTL: Duration = Duration::from_secs(3600);
const MAX_SNAPSHOTS: usize = 512;
const MAX_SNAPSHOT_BYTES: usize = 128 * 1024 * 1024;
const MAX_CONCURRENT_FETCHES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WebReadError {
    code: &'static str,
    message: &'static str,
}

impl WebReadError {
    const fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl fmt::Display for WebReadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for WebReadError {}

const BAD_CURSOR: WebReadError = WebReadError::new(
    "WEB_READ_CURSOR_INVALID",
    "The continuation is invalid, expired, or no longer available; read the URL afresh.",
);

pub(crate) struct WebReadArgs {
    pub(super) url: Url,
    cursor: Option<String>,
    limit: usize,
    revision: Option<String>,
    heading: Option<String>,
    view: ReadView,
    request: ReadRequest,
}

impl WebReadArgs {
    pub(super) fn is_continuation(&self) -> bool {
        self.cursor.is_some()
    }
    pub(super) fn from_request(
        request: &ReadRequest,
    ) -> Result<Option<Self>, resource_read::ReadError> {
        let reference = request.reference();
        if reference.source != "url" {
            return Ok(None);
        }
        let heading = request.select.heading.clone();
        if request
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.len() > MAX_CURSOR_BYTES)
            || request.cursor.is_some() && !matches!(request.view, ReadView::Auto | ReadView::Text)
            || heading.is_some() && !matches!(request.view, ReadView::Auto | ReadView::Text)
        {
            return Err(BAD_CURSOR.into());
        }
        if heading.is_some() || request.cursor.is_some() {
            request.select.only(&["heading", "limit"])?;
        }
        Ok(Some(Self {
            url: http::parse_url(&reference.id)?,
            cursor: request.cursor.clone(),
            limit: request
                .select
                .limit(READ_TEXT_DEFAULT_CHARS, READ_TEXT_MAX_CHARS),
            revision: reference.revision,
            heading,
            view: request.view,
            request: request.clone(),
        }))
    }
}

pub(crate) fn validate_resource_url(raw: &str) -> Result<(), resource_read::ReadError> {
    Ok(http::parse_url(raw).map(|_| ())?)
}

pub(crate) fn web_args(arguments: &str) -> Result<Option<WebReadArgs>, resource_read::ReadError> {
    WebReadArgs::from_request(&ReadRequest::parse(arguments)?)
}

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    principal: Option<String>,
    context: String,
    session: String,
}

impl Scope {
    fn current(context: &ApprovalContext) -> Self {
        Self {
            principal: super::CURRENT_PRINCIPAL_ID
                .try_with(Clone::clone)
                .ok()
                .flatten(),
            context: context.context_id.clone(),
            session: context.session_id.clone(),
        }
    }
}

fn views_compatible(a: ReadView, b: ReadView) -> bool {
    a == b
        || matches!(
            (a, b),
            (ReadView::Auto, ReadView::Text) | (ReadView::Text, ReadView::Auto)
        )
}

fn body_fingerprint(body: &str) -> String {
    let full = resource_read::digest(body.as_bytes());
    full[..16].to_owned()
}

fn is_valid_cursor_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 44
        && URL_SAFE_NO_PAD
            .decode(id)
            .is_ok_and(|bytes| !bytes.is_empty() && bytes.len() <= 32)
}

fn is_valid_fingerprint(fp: &str) -> bool {
    fp.len() == 16
        && fp
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

struct Snapshot {
    last_used: Instant,
    scope: Scope,
    key: [u8; 32],
    requested_url: Url,
    final_url: Url,
    observed_at: DateTime<Utc>,
    content: content::Extracted,
    body_fingerprint: String,
    revision: String,
    heading: Option<String>,
    view: ReadView,
}

impl Snapshot {
    fn bytes(&self) -> usize {
        self.content.body.capacity()
            + self.content.boundaries.capacity() * size_of::<usize>()
            + self.requested_url.as_str().len()
            + self.final_url.as_str().len()
            + self.scope.context.capacity()
            + self.scope.session.capacity()
            + self.scope.principal.as_ref().map_or(0, String::capacity)
            + self.heading.as_ref().map_or(0, String::capacity)
            + self.revision.capacity()
            + self.body_fingerprint.capacity()
            + self.content.title.as_ref().map_or(0, String::capacity)
            + self.content.author.as_ref().map_or(0, String::capacity)
            + self
                .content
                .published_at
                .as_ref()
                .map_or(0, String::capacity)
            + 512
    }

    fn page(&self, id: &str, start: usize, limit: usize) -> Result<WebPage, WebReadError> {
        let body = &self.content.body;
        let (end, fragment) = page_end(body, &self.content.boundaries, start, limit)?;
        let content = body[start..end].to_owned();
        let (markdown, text) = if self.content.markdown {
            (Some(content), None)
        } else {
            (None, Some(content))
        };
        let next_cursor = (end < body.len()).then(|| self.cursor(id, end));
        let reference = ResourceRef::new("url", self.requested_url.as_str()).pinned(&self.revision);
        let next = next_cursor.as_ref().map(|cursor| {
            serde_json::json!({
                "ref": reference,
                "view": self.view,
                "select": {"limit": limit, "heading": self.heading},
                "cursor": cursor
            })
        });
        Ok(WebPage {
            kind: "web_page",
            requested_url: self.requested_url.as_str().to_owned(),
            final_url: self.final_url.as_str().to_owned(),
            observed_at: self.observed_at,
            title: self.content.title.clone(),
            author: self.content.author.clone(),
            published_at: self.content.published_at.clone(),
            markdown,
            text,
            start_byte: start,
            end_byte: end,
            fragment,
            complete: next_cursor.is_none(),
            next_cursor,
            reference,
            next,
        })
    }

    fn cursor_mac(&self, id: &str, offset: usize) -> Hmac<Sha256> {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.key).expect("fixed HMAC key");
        mac.update(id.as_bytes());
        mac.update(&(offset as u64).to_be_bytes());
        mac
    }

    fn cursor(&self, id: &str, offset: usize) -> String {
        let tag = URL_SAFE_NO_PAD.encode(self.cursor_mac(id, offset).finalize().into_bytes());
        format!("{id}.{offset}.{tag}.{}", self.body_fingerprint)
    }
}

// Preserve whole Markdown blocks when they fit. A single oversized block is
// explicitly marked as a fragment and still makes progress at a UTF-8 boundary.
fn page_end(
    body: &str,
    boundaries: &[usize],
    start: usize,
    limit: usize,
) -> Result<(usize, bool), WebReadError> {
    let remaining = body
        .get(start..)
        .filter(|s| !s.is_empty())
        .ok_or(BAD_CURSOR)?;
    let cap = remaining
        .char_indices()
        .take(limit)
        .take_while(|(i, ch)| i + ch.len_utf8() <= MAX_PAGE_BYTES)
        .last()
        .map_or(start, |(i, ch)| start + i + ch.len_utf8());
    let ends_at_boundary = boundaries.binary_search(&cap).is_ok();
    let end = if cap == body.len() || ends_at_boundary {
        cap
    } else {
        let i = boundaries.partition_point(|&position| position <= cap);
        boundaries[..i]
            .last()
            .copied()
            .filter(|&position| position > start)
            .unwrap_or(cap)
    };
    let fragment = (start != 0 && boundaries.binary_search(&start).is_err())
        || (end != body.len() && boundaries.binary_search(&end).is_err());
    Ok((end, fragment))
}

#[derive(Serialize)]
pub(super) struct WebPage {
    kind: &'static str,
    requested_url: String,
    final_url: String,
    observed_at: DateTime<Utc>,
    title: Option<String>,
    author: Option<String>,
    published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    markdown: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    start_byte: usize,
    end_byte: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    fragment: bool,
    complete: bool,
    next_cursor: Option<String>,
    #[serde(rename = "ref")]
    reference: ResourceRef,
    next: Option<serde_json::Value>,
}

enum ContinueLookup {
    Hit(WebPage),
    Refetch {
        offset: usize,
        body_fp: Option<String>,
    },
    Invalid,
}

/// Ephemeral LRU cache and demand-driven continuation recovery.
/// Tampered, cross-scope, or malformed cursors never trigger a network request.
/// If a valid cursor's cached snapshot was evicted or lost across restart,
/// it transparently refetches and verifies the revision or extracted body
/// fingerprint before resuming at the requested byte offset.
#[derive(Default)]
struct SnapshotCache {
    entries: VecDeque<(String, Snapshot)>,
    bytes: usize,
}

impl SnapshotCache {
    fn remove_oldest(&mut self) {
        if let Some((_, snapshot)) = self.entries.pop_front() {
            self.bytes -= snapshot.bytes();
        }
    }

    fn expire(&mut self) {
        while self
            .entries
            .front()
            .is_some_and(|(_, snapshot)| snapshot.last_used.elapsed() >= SNAPSHOT_TTL)
        {
            self.remove_oldest();
        }
    }

    fn insert(&mut self, id: String, snapshot: Snapshot) -> Result<(), WebReadError> {
        self.expire();
        let bytes = snapshot.bytes();
        if bytes > MAX_SNAPSHOT_BYTES {
            return Err(WebReadError::new(
                "WEB_READ_LIMIT",
                "The extracted page exceeds the snapshot budget.",
            ));
        }
        while self.entries.len() >= MAX_SNAPSHOTS || self.bytes + bytes > MAX_SNAPSHOT_BYTES {
            self.remove_oldest();
        }
        self.bytes += bytes;
        self.entries.push_back((id, snapshot));
        Ok(())
    }

    fn lookup_continue(&mut self, args: &WebReadArgs, scope: &Scope) -> ContinueLookup {
        self.expire();
        let Some(cursor) = args.cursor.as_deref() else {
            return ContinueLookup::Invalid;
        };
        let mut parts = cursor.split('.');
        let (Some(id), Some(offset_raw), Some(tag_raw)) =
            (parts.next(), parts.next(), parts.next())
        else {
            return ContinueLookup::Invalid;
        };
        let body_fp = match (parts.next(), parts.next()) {
            (None, _) => None,
            (Some(fp), None) if is_valid_fingerprint(fp) => Some(fp.to_owned()),
            _ => return ContinueLookup::Invalid,
        };
        if !is_valid_cursor_id(id) {
            return ContinueLookup::Invalid;
        }
        let Ok(offset) = offset_raw.parse::<usize>() else {
            return ContinueLookup::Invalid;
        };
        let Ok(tag) = URL_SAFE_NO_PAD.decode(tag_raw) else {
            return ContinueLookup::Invalid;
        };
        if tag.len() != 32 {
            return ContinueLookup::Invalid;
        }
        if let Some(index) = self.entries.iter().position(|(key, _)| key == id) {
            let valid = {
                let (_, snapshot) = &self.entries[index];
                &snapshot.scope == scope
                    && snapshot.requested_url == args.url
                    && snapshot.heading == args.heading
                    && views_compatible(snapshot.view, args.view)
                    && args
                        .revision
                        .as_ref()
                        .is_none_or(|r| r == &snapshot.revision)
                    && body_fp
                        .as_deref()
                        .is_none_or(|fp| fp == snapshot.body_fingerprint)
                    && snapshot
                        .cursor_mac(id, offset)
                        .verify_slice(&tag)
                        .is_ok()
            };
            if !valid {
                return ContinueLookup::Invalid;
            }
            let (key, mut snapshot) = self.entries.remove(index).unwrap();
            snapshot.last_used = Instant::now();
            let page = snapshot.page(&key, offset, args.limit);
            self.entries.push_back((key, snapshot));
            return match page {
                Ok(page) => ContinueLookup::Hit(page),
                Err(_) => ContinueLookup::Invalid,
            };
        }
        if offset > 0 && (args.revision.is_some() || body_fp.is_some()) {
            ContinueLookup::Refetch { offset, body_fp }
        } else {
            ContinueLookup::Invalid
        }
    }
}

pub(super) struct WebReader {
    client: Mutex<Option<(Instant, reqwest::Client)>>,
    in_flight: Arc<Semaphore>,
    cache: Mutex<SnapshotCache>,
    #[cfg(test)]
    fixture: Option<reqwest::Client>,
}

impl Default for WebReader {
    fn default() -> Self {
        Self {
            client: Mutex::default(),
            in_flight: Arc::new(Semaphore::new(MAX_CONCURRENT_FETCHES)),
            cache: Mutex::default(),
            #[cfg(test)]
            fixture: None,
        }
    }
}

impl WebReader {
    pub(super) async fn read_result(
        &self,
        args: WebReadArgs,
        context: &ApprovalContext,
        permissions: &crate::permission::PermissionBroker,
        max_attachment: usize,
        decoders: resource_read::Decoders,
    ) -> Result<Box<super::ToolExecutionResult>, resource_read::ReadError> {
        let policy_digest = permissions.policy_digest();
        let output = self
            .read_scoped(args, context, max_attachment, decoders)
            .await?;
        if permissions.policy_digest() != policy_digest {
            return Err(
                "READ_FORBIDDEN: permissions changed during the public resource read".into(),
            );
        }
        Ok(output)
    }

    async fn read_scoped(
        &self,
        args: WebReadArgs,
        context: &ApprovalContext,
        max_attachment: usize,
        decoders: resource_read::Decoders,
    ) -> Result<Box<super::ToolExecutionResult>, resource_read::ReadError> {
        let scope = Scope::current(context);
        let refetch_target = if args.is_continuation() {
            match self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .lookup_continue(&args, &scope)
            {
                ContinueLookup::Hit(page) => {
                    return Ok(super::ToolExecutionResult::text(serde_json::to_string(
                        &page,
                    )?));
                }
                ContinueLookup::Invalid => return Err(BAD_CURSOR.into()),
                ContinueLookup::Refetch { offset, body_fp } => Some((offset, body_fp)),
            }
        } else {
            None
        };
        let is_refetch = refetch_target.is_some();
        let limit = args.limit;
        let expected_revision = args.revision.clone();
        let decoded = tokio::time::timeout(FETCH_TIMEOUT, async {
            let permit = self.in_flight.clone().acquire_owned().await.map_err(|_| {
                WebReadError::new(
                    "WEB_READ_BUSY",
                    "Too many public URL reads; try again later.",
                )
            })?;
            #[cfg(test)]
            let fetched = if let Some(fixture) = &self.fixture {
                self.fetch_for_read(fixture, &args, &decoders).await
            } else {
                let client = self.client()?;
                self.fetch_for_read(&client, &args, &decoders).await
            }?;
            #[cfg(not(test))]
            let fetched = {
                let client = self.client()?;
                self.fetch_for_read(&client, &args, &decoders).await?
            };
            let fetched = match fetched {
                FetchForRead::Complete(fetched) => fetched,
                FetchForRead::Range(result) => return Ok(WebDecoded::Other(result)),
            };
            // Keep the permit until the bounded parser actually stops even if
            // the caller abandons the async wait.
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                let media = fetched.media.essence_str();
                let reference = ResourceRef::new("url", args.url.as_str());
                let bytes =
                    content::decode_body(fetched.body, fetched.encoding, http::body_budget(media))?;
                let revision = format!("sha256:{}", resource_read::digest(&bytes));
                let locked = reference.pinned(&revision);
                if !is_refetch && args.revision.as_ref().is_some_and(|v| v != &revision) {
                    return Err("READ_VERSION_CHANGED: the public URL no longer serves the requested revision".into());
                }
                if !http::web_text(media) {
                    if args.heading.is_some() {
                        return Err("READ_UNSUPPORTED_VIEW: heading selection is only for public HTML or Markdown".into());
                    }
                    let mut name = fetched
                        .final_url
                        .path_segments()
                        .and_then(|mut p| p.next_back())
                        .filter(|s| !s.is_empty())
                        .unwrap_or("download")
                        .to_owned();
                    if media == "application/zip" && !name.ends_with(".zip") {
                        name.push_str(".zip");
                    }
                    let result = resource_read::read_pinned_bytes(
                        &locked,
                        &name,
                        Some(media),
                        &args.request,
                        bytes,
                        max_attachment,
                        &decoders,
                    )?;
                    let mut resource: serde_json::Value = serde_json::from_str(&result.text)?;
                    resource["final_url"] = serde_json::json!(fetched.final_url.as_str());
                    resource["observed_at"] = serde_json::json!(fetched.observed_at);
                    return Ok(WebDecoded::Other(
                        super::ToolExecutionResult::with_attachments(
                            serde_json::to_string(&resource)?,
                            result.model_attachments,
                        ),
                    ));
                }
                args.request.select.only(&["heading", "limit"])?;
                if !matches!(args.view, ReadView::Auto | ReadView::Text | ReadView::Metadata) {
                    return Err(
                        "READ_UNSUPPORTED_VIEW: public web text supports text and metadata".into(),
                    );
                }
                let content = content::extract(
                    bytes,
                    &fetched.media,
                    &fetched.final_url,
                    http::ContentEncoding::Identity,
                )?;
                let content = content::section(content, args.heading.as_deref())?;
                if args.view == ReadView::Metadata {
                    return Ok(WebDecoded::Other(resource_read::result(
                        resource_read::observation(
                            &locked,
                            "metadata",
                            serde_json::json!({
                                "title": content.title,
                                "author": content.author,
                                "published_at": content.published_at,
                                "final_url": fetched.final_url.as_str(),
                                "observed_at": fetched.observed_at,
                                "available_views": ["text", "metadata"],
                            }),
                            None,
                        ),
                    )?));
                }
                let mut key = [0; 32];
                getrandom::fill(&mut key).map_err(|_| {
                    WebReadError::new(
                        "WEB_READ_UNAVAILABLE",
                        "Could not create a secure continuation.",
                    )
                })?;
                let fp = body_fingerprint(&content.body);
                Ok::<_, resource_read::ReadError>(WebDecoded::Snapshot(Box::new(Snapshot {
                    last_used: Instant::now(),
                    scope,
                    key,
                    requested_url: args.url,
                    final_url: fetched.final_url,
                    observed_at: fetched.observed_at,
                    content,
                    body_fingerprint: fp,
                    revision,
                    heading: args.heading,
                    view: args.view,
                })))
            })
            .await
            .map_err(|_| {
                WebReadError::new("WEB_READ_UNAVAILABLE", "The page parser could not finish.")
            })?
        })
        .await
        .map_err(|_| {
            WebReadError::new(
                "WEB_READ_TIMEOUT",
                "The public URL read exceeded its deadline.",
            )
        })??;
        let snapshot = match decoded {
            WebDecoded::Snapshot(snapshot) => *snapshot,
            WebDecoded::Other(result) => return Ok(result),
        };
        let start = if let Some((offset, body_fp)) = refetch_target {
            let revision_matches = expected_revision.as_deref() == Some(snapshot.revision.as_str());
            let body_matches = body_fp.as_deref() == Some(snapshot.body_fingerprint.as_str());
            if !revision_matches && !body_matches {
                return Err("READ_VERSION_CHANGED: the public URL content changed since the previous page; read the URL without cursor or revision to load the updated page".into());
            }
            if offset >= snapshot.content.body.len()
                || !snapshot.content.body.is_char_boundary(offset)
            {
                return Err(BAD_CURSOR.into());
            }
            offset
        } else {
            0
        };
        // Only cache snapshots which will actually have a continuation.
        let id = URL_SAFE_NO_PAD.encode(&snapshot.key[..16]);
        let page = snapshot.page(&id, start, limit)?;
        if page.next_cursor.is_some() {
            self.cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(id, snapshot)?;
        }
        Ok(super::ToolExecutionResult::text(serde_json::to_string(
            &page,
        )?))
    }

    async fn fetch_for_read(
        &self,
        client: &reqwest::Client,
        args: &WebReadArgs,
        decoders: &resource_read::Decoders,
    ) -> Result<FetchForRead, resource_read::ReadError> {
        if args.view != ReadView::Bytes
            && !args
                .revision
                .as_ref()
                .is_some_and(|s| s.starts_with("http-range:"))
        {
            return Ok(FetchForRead::Complete(Box::new(
                http::fetch(client, args.url.clone(), decoders).await?,
            )));
        }
        if args.view != ReadView::Bytes {
            return Err("READ_UNSUPPORTED_VIEW: a remote range reference is for byte windows; open the URL with a native format reader within its size budget".into());
        }
        args.request.select.only(&["byte_offset", "limit"])?;
        let mut source =
            http::RangeSource::initial(client, args.url.clone(), args.revision.as_deref()).await?;
        let reference = ResourceRef::new("url", args.url.as_str()).pinned(source.revision());
        let start = args.request.select.byte_offset.unwrap_or(0);
        if start > source.size {
            return Err("READ_RANGE: byte offset outside the resource".into());
        }
        let end = source
            .size
            .min(start + args.request.select.limit(256, 1024) as u64);
        let bytes = if start < end {
            source.read(start, end - 1).await?
        } else {
            Vec::new()
        };
        Ok(FetchForRead::Range(resource_read::result(resource_read::observation(
            &reference,"bytes",serde_json::json!({"start_byte":start,"end_byte":end,"hex":resource_read::hex(&bytes),
                "size_bytes":source.size,"media_type":source.media.essence_str(),"final_url":source.final_url().as_str()}),
            (end<source.size).then(||resource_read::continuation(&reference,"bytes",serde_json::json!({"byte_offset":end,"limit":args.request.select.limit(256,1024)})))
        ))?))
    }

    fn client(&self) -> Result<reqwest::Client, WebReadError> {
        {
            let guard = self
                .client
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((created, client)) = guard.as_ref() {
                if created.elapsed() < CLIENT_TTL {
                    return Ok(client.clone());
                }
            }
        }
        let client = http::client()?;
        let mut guard = self
            .client
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some((Instant::now(), client.clone()));
        Ok(client)
    }

    #[cfg(test)]
    pub(crate) fn set_http_fixture(&mut self, address: std::net::SocketAddr) {
        self.fixture = Some(http::loopback_fixture_client(address));
    }
}

enum WebDecoded {
    Snapshot(Box<Snapshot>),
    Other(Box<super::ToolExecutionResult>),
}

enum FetchForRead {
    Complete(Box<http::Fetched>),
    Range(Box<super::ToolExecutionResult>),
}

#[cfg(test)]
mod tests;
