//! The anonymous, Runtime-owned source for the native `read` tool.

mod content;
mod http;

use super::filesystem::{READ_TEXT_DEFAULT_CHARS, READ_TEXT_MAX_CHARS};
use crate::permission::ApprovalContext;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::VecDeque;
use std::fmt;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

pub(crate) const CAPABILITY: &str = "read_url";
pub(super) const MAX_URL_BYTES: usize = 4_096;
pub(super) const MAX_CURSOR_BYTES: usize = 96;
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_PAGE_BYTES: usize = 24 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const SNAPSHOT_TTL: Duration = Duration::from_secs(300);
const MAX_SNAPSHOTS: usize = 24;
const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONCURRENT_FETCHES: usize = 4;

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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WebReadInput {
    url: String,
    cursor: Option<String>,
    limit: Option<usize>,
    #[serde(rename = "approval_scope")]
    _approval_scope: Option<crate::approval::ApprovalScope>,
}

pub(crate) struct WebReadArgs {
    pub(super) url: Url,
    cursor: Option<String>,
    limit: usize,
}

impl WebReadArgs {
    pub(super) fn is_continuation(&self) -> bool {
        self.cursor.is_some()
    }
}

/// Check the argument shape before resolving a Target. The URL branch is
/// deliberately closed: filesystem selectors, credentials, headers and
/// arbitrary backend options do not become request inputs.
pub(crate) fn web_args(
    arguments: &str,
) -> Result<Option<WebReadArgs>, Box<dyn std::error::Error + Send + Sync>> {
    let value: serde_json::Value = serde_json::from_str(arguments)?;
    let object = value.as_object().ok_or("read requires a JSON object")?;
    if !object.contains_key("url") {
        if object.contains_key("cursor") {
            return Err("read.cursor requires read.url".into());
        }
        if object
            .get("path")
            .and_then(serde_json::Value::as_str)
            .is_none()
        {
            return Err("read requires either path or url".into());
        }
        return Ok(None);
    }
    let args: WebReadInput = serde_json::from_str(arguments)?;
    let url = http::parse_url(&args.url)?;
    let limit = args.limit.unwrap_or(READ_TEXT_DEFAULT_CHARS);
    if !(1..=READ_TEXT_MAX_CHARS).contains(&limit) {
        return Err(format!("read.limit must be between 1 and {READ_TEXT_MAX_CHARS}").into());
    }
    if args
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.is_empty() || cursor.len() > MAX_CURSOR_BYTES)
    {
        return Err(BAD_CURSOR.into());
    }
    Ok(Some(WebReadArgs {
        url,
        cursor: args.cursor,
        limit,
    }))
}

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    principal: Option<String>,
    context: String,
    session: String,
    policy: String,
}

impl Scope {
    fn current(context: &ApprovalContext, policy: String) -> Self {
        Self {
            principal: super::CURRENT_PRINCIPAL_ID
                .try_with(Clone::clone)
                .ok()
                .flatten(),
            context: context.context_id.clone(),
            session: context.session_id.clone(),
            policy,
        }
    }
}

struct Snapshot {
    created: Instant,
    scope: Scope,
    key: [u8; 32],
    requested_url: Url,
    final_url: Url,
    observed_at: DateTime<Utc>,
    content: content::Extracted,
    limit: usize,
}

impl Snapshot {
    fn bytes(&self) -> usize {
        self.content.body.capacity()
            + self.content.boundaries.capacity() * size_of::<usize>()
            + self.requested_url.as_str().len()
            + self.final_url.as_str().len()
            + self.scope.context.capacity()
            + self.scope.session.capacity()
            + self.scope.policy.capacity()
            + self.scope.principal.as_ref().map_or(0, String::capacity)
            + self.content.title.as_ref().map_or(0, String::capacity)
            + self.content.author.as_ref().map_or(0, String::capacity)
            + self
                .content
                .published_at
                .as_ref()
                .map_or(0, String::capacity)
            + 512
    }

    fn page(&self, id: &str, start: usize) -> Result<WebPage, WebReadError> {
        let body = &self.content.body;
        let (end, fragment) = page_end(body, &self.content.boundaries, start, self.limit)?;
        let content = body[start..end].to_owned();
        let (markdown, text) = if self.content.markdown {
            (Some(content), None)
        } else {
            (None, Some(content))
        };
        let next_cursor = (end < body.len()).then(|| self.cursor(id, end));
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
        format!("{id}.{offset}.{tag}")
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
}

/// Ephemeral and demand-driven. No refetch on continuation and no background
/// sweeper. An invalid cursor cannot be turned into a network request.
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
            .is_some_and(|(_, snapshot)| snapshot.created.elapsed() >= SNAPSHOT_TTL)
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

    fn continue_page(
        &mut self,
        args: &WebReadArgs,
        scope: &Scope,
    ) -> Result<WebPage, WebReadError> {
        self.expire();
        let cursor = args.cursor.as_deref().ok_or(BAD_CURSOR)?;
        let mut parts = cursor.splitn(3, '.');
        let id = parts.next().ok_or(BAD_CURSOR)?;
        let offset = parts
            .next()
            .and_then(|offset| offset.parse().ok())
            .ok_or(BAD_CURSOR)?;
        let tag = URL_SAFE_NO_PAD
            .decode(parts.next().ok_or(BAD_CURSOR)?)
            .map_err(|_| BAD_CURSOR)?;
        let (_, snapshot) = self
            .entries
            .iter()
            .find(|(key, snapshot)| {
                key == id
                    && &snapshot.scope == scope
                    && snapshot.requested_url == args.url
                    && snapshot.limit == args.limit
            })
            .ok_or(BAD_CURSOR)?;
        snapshot
            .cursor_mac(id, offset)
            .verify_slice(&tag)
            .map_err(|_| BAD_CURSOR)?;
        snapshot.page(id, offset)
    }
}

pub(super) struct WebReader {
    client: OnceLock<Result<reqwest::Client, WebReadError>>,
    in_flight: Arc<Semaphore>,
    cache: Mutex<SnapshotCache>,
    #[cfg(test)]
    fixture: Option<reqwest::Client>,
}

impl Default for WebReader {
    fn default() -> Self {
        Self {
            client: OnceLock::new(),
            in_flight: Arc::new(Semaphore::new(MAX_CONCURRENT_FETCHES)),
            cache: Mutex::default(),
            #[cfg(test)]
            fixture: None,
        }
    }
}

impl WebReader {
    pub(super) async fn read(
        &self,
        args: WebReadArgs,
        context: &ApprovalContext,
        policy_digest: String,
    ) -> Result<WebPage, Box<dyn std::error::Error + Send + Sync>> {
        let scope = Scope::current(context, policy_digest);
        if args.is_continuation() {
            return Ok(self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .continue_page(&args, &scope)?);
        }
        let permit = self.in_flight.clone().try_acquire_owned().map_err(|_| {
            WebReadError::new(
                "WEB_READ_BUSY",
                "Too many public URL reads; try again later.",
            )
        })?;
        let snapshot = tokio::time::timeout(FETCH_TIMEOUT, async {
            #[cfg(test)]
            let fetched = if let Some(fixture) = &self.fixture {
                http::fetch(fixture, args.url.clone()).await
            } else {
                http::fetch(self.client()?, args.url.clone()).await
            }?;
            #[cfg(not(test))]
            let fetched = http::fetch(self.client()?, args.url.clone()).await?;
            // Keep the permit until the bounded parser actually stops even if
            // the caller abandons the async wait.
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                let content = content::extract(
                    fetched.body,
                    &fetched.media,
                    &fetched.final_url,
                    fetched.gzip,
                )?;
                let mut key = [0; 32];
                getrandom::fill(&mut key).map_err(|_| {
                    WebReadError::new(
                        "WEB_READ_UNAVAILABLE",
                        "Could not create a secure continuation.",
                    )
                })?;
                Ok::<_, WebReadError>(Snapshot {
                    created: Instant::now(),
                    scope,
                    key,
                    requested_url: args.url,
                    final_url: fetched.final_url,
                    observed_at: fetched.observed_at,
                    content,
                    limit: args.limit,
                })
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
        // Only cache snapshots which will actually have a continuation.
        let id = URL_SAFE_NO_PAD.encode(&snapshot.key[..16]);
        let page = snapshot.page(&id, 0)?;
        if page.next_cursor.is_some() {
            self.cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(id, snapshot)?;
        }
        Ok(page)
    }

    fn client(&self) -> Result<&reqwest::Client, WebReadError> {
        self.client
            .get_or_init(http::client)
            .as_ref()
            .map_err(|err| *err)
    }

    #[cfg(test)]
    pub(crate) fn set_http_fixture(&mut self, address: std::net::SocketAddr) {
        self.fixture = Some(http::loopback_fixture_client(address));
    }
}

#[cfg(test)]
mod tests;
