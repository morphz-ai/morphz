use super::{WebReadError, MAX_BODY_BYTES, MAX_URL_BYTES};
use crate::http_transport::{self, HttpProxyMode, HttpProxyScope};
use chrono::{DateTime, Utc};
use reqwest::dns::{Name, Resolve, Resolving};
use reqwest::{header, Client, RequestBuilder, StatusCode, Url};
use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

const MAX_REDIRECTS: usize = 10;
const MAX_DNS_ADDRESSES: usize = 128;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const RETRY_BACKOFFS: [Duration; 2] = [Duration::from_millis(200), Duration::from_millis(600)];
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const PUBLIC_ONLY: WebReadError = WebReadError::new(
    "WEB_READ_PUBLIC_ONLY",
    "Only public HTTP(S) destinations on their standard port are allowed.",
);
const BAD_URL: WebReadError = WebReadError::new(
    "WEB_READ_INVALID_URL",
    "Provide an absolute public HTTP(S) URL without credentials.",
);
pub(super) const BODY_LIMIT: WebReadError = WebReadError::new(
    "WEB_READ_LIMIT",
    "The response exceeds the public URL read byte budget.",
);

pub(super) fn parse_url(raw: &str) -> Result<Url, WebReadError> {
    let authority = raw
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or_default())
        .ok_or(BAD_URL)?;
    if raw.len() > MAX_URL_BYTES
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
        || authority.is_empty()
        || authority.contains('@')
    {
        return Err(BAD_URL);
    }
    let mut url = Url::parse(raw).map_err(|_| BAD_URL)?;
    validate_url(&url)?;
    url.set_fragment(None);
    Ok(url)
}

pub(super) fn validate_url(url: &Url) -> Result<(), WebReadError> {
    if url.as_str().len() > MAX_URL_BYTES
        || !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(BAD_URL);
    }
    // URL normalizes explicit default ports. Do not turn a webpage reader into
    // a general endpoint client for arbitrary services.
    if url.port().is_some() {
        return Err(PUBLIC_ONLY);
    }
    match url.host().ok_or(BAD_URL)? {
        url::Host::Domain(domain) if public_domain(domain) => Ok(()),
        url::Host::Ipv4(ip) if public_address(ip.into()) => Ok(()),
        url::Host::Ipv6(ip) if public_address(ip.into()) => Ok(()),
        _ => Err(PUBLIC_ONLY),
    }
}

fn public_domain(domain: &str) -> bool {
    let domain = domain.trim_end_matches('.');
    domain.contains('.')
        && ![
            ".local",
            ".localhost",
            ".internal",
            ".home.arpa",
            ".lan",
            ".test",
            ".invalid",
            ".onion",
        ]
        .iter()
        .any(|suffix| domain.ends_with(suffix))
        && domain != "home.arpa"
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_documentation()
                && !matches!(
                    (a, b, c),
                    (0 | 127 | 224..=255, _, _)
                        | (100, 64..=127, _)
                        | (169, 254, _)
                        | (192, 0, 0)
                        | (192, 88, 99)
                        | (198, 18 | 19, _)
                )
        }
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            // Conservatively accept only the allocated global-unicast space;
            // no mapped addresses, NAT64, multicast, local networks or tunnels.
            (0x2000..=0x3fff).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002 | 0x3ffe, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

fn public_answers(
    results: impl Iterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, WebReadError> {
    let answers: Vec<_> = results.take(MAX_DNS_ADDRESSES + 1).collect();
    if answers.is_empty() {
        return Err(WebReadError::new(
            "WEB_READ_DNS",
            "The public hostname did not resolve.",
        ));
    }
    if answers.len() > MAX_DNS_ADDRESSES || answers.iter().any(|addr| !public_address(addr.ip())) {
        return Err(PUBLIC_ONLY);
    }
    Ok(answers)
}

fn env_proxy_hosts() -> HashSet<String> {
    let mut hosts = HashSet::new();
    hosts.insert("localhost".to_string());
    for var in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        let Ok(raw) = std::env::var(var) else {
            continue;
        };
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let parsed = Url::parse(raw).or_else(|_| Url::parse(&format!("http://{raw}")));
        if let Ok(url) = parsed {
            if let Some(url::Host::Domain(host)) = url.host() {
                let normalized = host.trim_end_matches('.').to_ascii_lowercase();
                if !normalized.is_empty() {
                    hosts.insert(normalized);
                }
            }
        }
    }
    hosts
}

pub(super) struct PublicDns {
    allowed_proxy_hosts: Arc<HashSet<String>>,
}

impl PublicDns {
    pub(super) fn strict() -> Self {
        Self {
            allowed_proxy_hosts: Arc::new(HashSet::new()),
        }
    }

    pub(super) fn with_proxy_hosts(hosts: HashSet<String>) -> Self {
        Self {
            allowed_proxy_hosts: Arc::new(hosts),
        }
    }

    fn for_mode(mode: HttpProxyMode) -> Self {
        match mode {
            HttpProxyMode::System => Self::with_proxy_hosts(env_proxy_hosts()),
            HttpProxyMode::Direct => Self::strict(),
        }
    }
}

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        let allowed_proxy_hosts = Arc::clone(&self.allowed_proxy_hosts);
        Box::pin(async move {
            let name = name.as_str().trim_end_matches('.');
            let normalized = name.to_ascii_lowercase();
            // Destination URLs already passed `validate_url` (which blocks
            // localhost, `.local`, `.internal`, and private/reserved IPs on
            // every hop), so allowing configured proxy hostnames here only lets
            // the transport reach the proxy itself.
            if allowed_proxy_hosts.contains(&normalized) {
                let addresses = tokio::net::lookup_host((format!("{name}."), 0)).await?;
                return Ok(Box::new(addresses) as reqwest::dns::Addrs);
            }
            if !public_domain(name) {
                return Err(PUBLIC_ONLY.into());
            }
            // The connector consumes these very answers, rather than doing a
            // second lookup after a hostname was checked. A fully qualified
            // name also prevents a local resolver search-suffix expansion.
            let addresses = tokio::net::lookup_host((format!("{name}."), 0)).await?;
            Ok(Box::new(public_answers(addresses)?.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn configure_client_builder(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .retry(reqwest::retry::never())
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .pool_max_idle_per_host(16)
        .pool_idle_timeout(POOL_IDLE_TIMEOUT)
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .user_agent(concat!(
            "Morphz/",
            env!("CARGO_PKG_VERSION"),
            " public-read"
        ))
}

pub(super) fn client() -> Result<Client, WebReadError> {
    let mode = http_transport::configured_proxy_mode(HttpProxyScope::WebRead);
    let builder = configure_client_builder(http_transport::client_builder(HttpProxyScope::WebRead))
        .dns_resolver(Arc::new(PublicDns::for_mode(mode)));
    http_transport::build_client(builder, HttpProxyScope::WebRead).map_err(|error| {
        tracing::warn!(
            event_code = "tool.web_read.client_build_failed",
            error = %error,
            "Failed to initialize public web read HTTP client"
        );
        WebReadError::new(
            "WEB_READ_UNAVAILABLE",
            "The anonymous HTTP reader is unavailable.",
        )
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ContentEncoding {
    Identity,
    Gzip,
    Deflate,
}

fn is_retryable_status(status: StatusCode) -> bool {
    matches!(status.as_u16(), 500 | 502 | 503 | 504)
}

async fn send_with_retry(
    build: impl Fn() -> RequestBuilder,
) -> Result<reqwest::Response, WebReadError> {
    let mut attempt = 0;
    loop {
        match build().send().await {
            Ok(response)
                if is_retryable_status(response.status()) && attempt < RETRY_BACKOFFS.len() =>
            {
                drop(response);
                tokio::time::sleep(RETRY_BACKOFFS[attempt]).await;
                attempt += 1;
            }
            Ok(response) => return Ok(response),
            Err(error) if should_retry_transport(&error) && attempt < RETRY_BACKOFFS.len() => {
                tokio::time::sleep(RETRY_BACKOFFS[attempt]).await;
                attempt += 1;
            }
            Err(error) => return Err(transport_error(error)),
        }
    }
}

pub(super) struct Fetched {
    pub body: Vec<u8>,
    pub media: mime::Mime,
    pub final_url: Url,
    pub observed_at: DateTime<Utc>,
    pub encoding: ContentEncoding,
}

pub(super) async fn fetch(
    client: &Client,
    mut url: Url,
    decoders: &super::resource_read::Decoders,
) -> Result<Fetched, WebReadError> {
    for hop in 0..=MAX_REDIRECTS {
        validate_url(&url)?;
        let response = send_with_retry(|| {
            client
                .get(url.clone())
                .header(
                    header::ACCEPT,
                    "text/html, application/xhtml+xml, text/plain;q=0.9, text/markdown;q=0.9, application/pdf;q=0.8, */*;q=0.5",
                )
                .header(header::ACCEPT_ENCODING, "gzip, deflate, identity")
        })
        .await?;
        let status = response.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_REDIRECTS {
                return Err(WebReadError::new(
                    "WEB_READ_REDIRECT_LIMIT",
                    "The page redirected too many times.",
                ));
            }
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .filter(|value| {
                    value.len() <= MAX_URL_BYTES
                        && !value.contains('\\')
                        && !value.chars().any(char::is_control)
                })
                .ok_or_else(|| {
                    WebReadError::new("WEB_READ_REDIRECT", "The page sent an invalid redirect.")
                })?;
            url = url.join(location).map_err(|_| BAD_URL)?;
            url.set_fragment(None);
            continue;
        }
        return read_response(url, response, decoders).await;
    }
    unreachable!("the redirect limit always returns");
}

pub(super) struct RangeSource {
    url: Url,
    client: Client,
    pub size: u64,
    pub etag: String,
    pub media: mime::Mime,
    requests: usize,
    transferred: usize,
}

impl RangeSource {
    pub(super) async fn initial(
        client: &Client,
        mut url: Url,
        expected: Option<&str>,
    ) -> Result<Self, WebReadError> {
        let response = request_range(client, &mut url, 0, 0, expected, None).await?;
        let (_, _, size) = response.bounds;
        if size > 2 * 1024 * 1024 * 1024 {
            return Err(BODY_LIMIT);
        }
        Ok(Self {
            url,
            client: client.clone(),
            size,
            etag: response.etag,
            media: response.media,
            requests: 1,
            transferred: 1,
        })
    }
    pub(super) async fn read(&mut self, start: u64, end: u64) -> Result<Vec<u8>, WebReadError> {
        if start > end
            || end >= self.size
            || self.requests >= 64
            || end - start + 1 > 1024 * 1024
            || self.transferred + (end - start + 1) as usize
                > super::super::resource_read::INPUT_BUDGET
        {
            return Err(BODY_LIMIT);
        }
        self.requests += 1;
        let mut url = self.url.clone();
        let response =
            request_range(&self.client, &mut url, start, end, None, Some(&self.etag)).await?;
        if url != self.url
            || response.bounds.2 != self.size
            || response.media.essence_str() != self.media.essence_str()
        {
            return Err(WebReadError::new(
                "READ_VERSION_CHANGED",
                "The range resource's origin, size or media type changed.",
            ));
        }
        self.transferred += response.bytes.len();
        Ok(response.bytes)
    }
    pub(super) fn final_url(&self) -> &Url {
        &self.url
    }
    pub(super) fn revision(&self) -> String {
        range_revision(&self.url, &self.etag)
    }
}

struct RangeResponse {
    bounds: (u64, u64, u64),
    etag: String,
    media: mime::Mime,
    bytes: Vec<u8>,
}

async fn request_range(
    client: &Client,
    url: &mut Url,
    start: u64,
    end: u64,
    expected_revision: Option<&str>,
    expected_etag: Option<&str>,
) -> Result<RangeResponse, WebReadError> {
    const UNAVAILABLE: WebReadError = WebReadError::new(
        "WEB_READ_RANGE_UNAVAILABLE",
        "The server did not provide a strong-validator bounded byte range.",
    );
    const CHANGED: WebReadError = WebReadError::new(
        "READ_VERSION_CHANGED",
        "The range resource no longer serves the pinned byte version.",
    );
    for hop in 0..=MAX_REDIRECTS {
        validate_url(url)?;
        let mut response = send_with_retry(|| {
            let mut request = client
                .get(url.clone())
                .header(header::RANGE, format!("bytes={start}-{end}"))
                .header(header::ACCEPT_ENCODING, "identity");
            if let Some(etag) = expected_etag {
                request = request.header(header::IF_MATCH, etag);
            }
            request
        })
        .await?;
        if response.status().is_redirection()
            && matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308)
        {
            if expected_etag.is_some() || hop == MAX_REDIRECTS {
                return Err(UNAVAILABLE);
            }
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .filter(|v| {
                    v.len() <= MAX_URL_BYTES
                        && !v.contains('\\')
                        && !v.chars().any(char::is_control)
                })
                .ok_or(UNAVAILABLE)?;
            *url = url.join(location).map_err(|_| BAD_URL)?;
            url.set_fragment(None);
            continue;
        }
        match response.status() {
            StatusCode::PARTIAL_CONTENT => {}
            StatusCode::PRECONDITION_FAILED => return Err(CHANGED),
            StatusCode::UNAUTHORIZED => {
                return Err(WebReadError::new(
                    "WEB_READ_LOGIN_REQUIRED",
                    "The site requires authentication.",
                ))
            }
            StatusCode::FORBIDDEN => {
                return Err(WebReadError::new(
                    "WEB_READ_ACCESS_DENIED",
                    "The site refused an anonymous read.",
                ))
            }
            StatusCode::NOT_FOUND | StatusCode::GONE => {
                return Err(WebReadError::new(
                    "WEB_READ_NOT_FOUND",
                    "The public resource is unavailable.",
                ))
            }
            StatusCode::TOO_MANY_REQUESTS => {
                return Err(WebReadError::new(
                    "WEB_READ_RATE_LIMITED",
                    "The site is rate limiting requests.",
                ))
            }
            _ => return Err(UNAVAILABLE),
        }
        let etag = response
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .filter(|v| {
                v.len() >= 2
                    && v.len() <= 256
                    && v.starts_with('"')
                    && v.ends_with('"')
                    && !v[1..v.len() - 1].contains('"')
            })
            .ok_or(UNAVAILABLE)?
            .to_owned();
        if expected_etag.is_some_and(|expected| expected != etag)
            || expected_revision.is_some_and(|expected| expected != range_revision(url, &etag))
        {
            return Err(CHANGED);
        }
        if response
            .headers()
            .get(header::CONTENT_ENCODING)
            .is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
        {
            return Err(UNAVAILABLE);
        }
        let bounds = response
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| {
                let (range, size) = v.strip_prefix("bytes ")?.split_once('/')?;
                let (a, b) = range.split_once('-')?;
                Some((
                    a.parse::<u64>().ok()?,
                    b.parse::<u64>().ok()?,
                    size.parse::<u64>().ok()?,
                ))
            })
            .filter(|&(a, b, n)| a == start && b == end && n > b)
            .ok_or(UNAVAILABLE)?;
        let media = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<mime::Mime>().ok())
            .filter(|v| supported(v.essence_str()))
            .ok_or(UNAVAILABLE)?;
        let length = (end - start + 1) as usize;
        let mut bytes = Vec::with_capacity(length);
        while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
            if chunk.len() > length - bytes.len() {
                return Err(UNAVAILABLE);
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.len() != length {
            return Err(UNAVAILABLE);
        }
        return Ok(RangeResponse {
            bounds,
            etag,
            media,
            bytes,
        });
    }
    Err(UNAVAILABLE)
}

pub(super) fn range_revision(url: &Url, etag: &str) -> String {
    format!(
        "http-range:{}",
        super::super::resource_read::digest(format!("{}\n{etag}", url.as_str()).as_bytes())
    )
}

async fn read_response(
    url: Url,
    mut response: reqwest::Response,
    decoders: &super::resource_read::Decoders,
) -> Result<Fetched, WebReadError> {
    match response.status() {
        StatusCode::OK => {}
        StatusCode::UNAUTHORIZED | StatusCode::PROXY_AUTHENTICATION_REQUIRED => {
            return Err(WebReadError::new(
                "WEB_READ_LOGIN_REQUIRED",
                "The site requires authentication.",
            ))
        }
        StatusCode::PAYMENT_REQUIRED
        | StatusCode::FORBIDDEN
        | StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS => {
            return Err(WebReadError::new(
                "WEB_READ_ACCESS_DENIED",
                "The site refused an anonymous read.",
            ))
        }
        StatusCode::NOT_FOUND | StatusCode::GONE => {
            return Err(WebReadError::new(
                "WEB_READ_NOT_FOUND",
                "The public page is unavailable.",
            ))
        }
        StatusCode::TOO_MANY_REQUESTS => {
            return Err(WebReadError::new(
                "WEB_READ_RATE_LIMITED",
                "The site is rate limiting requests; wait before retrying.",
            ))
        }
        StatusCode::NO_CONTENT => {
            return Err(WebReadError::new(
                "WEB_READ_NO_CONTENT",
                "The site returned no readable content.",
            ))
        }
        _ => {
            return Err(WebReadError::new(
                "WEB_READ_HTTP_ERROR",
                "The site did not return a complete successful response.",
            ))
        }
    }
    if response
        .headers()
        .get("cf-mitigated")
        .is_some_and(|h| h == "challenge")
    {
        return Err(WebReadError::new(
            "WEB_READ_ACCESS_DENIED",
            "The site returned a verification page.",
        ));
    }
    let media: mime::Mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .filter(|value: &mime::Mime| {
            supported(value.essence_str())
                || value.essence_str() == "application/octet-stream"
                    && url
                        .path_segments()
                        .and_then(|mut parts| parts.next_back())
                        .is_some_and(|name| {
                            decoders.has(name, super::resource_read::Format::Unknown)
                        })
        })
        .ok_or_else(|| {
            WebReadError::new(
                "WEB_READ_UNSUPPORTED_TYPE",
                "No native reader accepts the declared public content type.",
            )
        })?;
    let budget = body_budget(media.essence_str());
    let encoding = response.headers().get_all(header::CONTENT_ENCODING);
    let mut encodings = encoding.iter();
    let content_encoding = match (encodings.next(), encodings.next()) {
        (None, None) => ContentEncoding::Identity,
        (Some(value), None) if value.as_bytes().eq_ignore_ascii_case(b"identity") => {
            ContentEncoding::Identity
        }
        (Some(value), None) if value.as_bytes().eq_ignore_ascii_case(b"gzip") => {
            ContentEncoding::Gzip
        }
        (Some(value), None) if value.as_bytes().eq_ignore_ascii_case(b"deflate") => {
            ContentEncoding::Deflate
        }
        _ => {
            return Err(WebReadError::new(
                "WEB_READ_UNSUPPORTED_ENCODING",
                "The page used an unsupported HTTP encoding.",
            ))
        }
    };
    if response
        .content_length()
        .is_some_and(|length| length > budget as u64)
    {
        return Err(BODY_LIMIT);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if chunk.len() > budget - body.len() {
            return Err(BODY_LIMIT);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Fetched {
        body,
        media,
        final_url: url,
        observed_at: Utc::now(),
        encoding: content_encoding,
    })
}

pub(super) fn web_text(value: &str) -> bool {
    matches!(
        value,
        "text/html"
            | "application/xhtml+xml"
            | "text/plain"
            | "text/markdown"
            | "application/xml"
            | "text/xml"
            | "application/rss+xml"
            | "application/atom+xml"
            | "text/yaml"
            | "application/yaml"
            | "application/x-yaml"
            | "application/ld+json"
            | "application/problem+json"
    )
}

pub(super) fn body_budget(value: &str) -> usize {
    if web_text(value) {
        MAX_BODY_BYTES
    } else {
        super::super::resource_read::INPUT_BUDGET
    }
}

fn supported(value: &str) -> bool {
    web_text(value)
        || matches!(
            value,
            "application/pdf"
                | "application/json"
                | "image/png"
                | "image/jpeg"
                | "image/webp"
                | "image/gif"
                | "text/csv"
                | "text/tab-separated-values"
                | "text/vtt"
                | "application/x-subrip"
                | "application/zip"
                | "application/x-tar"
                | "application/gzip"
                | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
                | "video/mp4"
                | "video/quicktime"
                | "video/webm"
                | "video/x-matroska"
                | "audio/wav"
                | "audio/x-wav"
                | "audio/mpeg"
                | "audio/mp4"
                | "audio/aac"
                | "audio/ogg"
                | "audio/flac"
        )
}

fn find_web_read_error(error: &reqwest::Error) -> Option<WebReadError> {
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        if let Some(error) = cause.downcast_ref::<WebReadError>() {
            return Some(*error);
        }
        source = cause.source();
    }
    None
}

fn should_retry_transport(error: &reqwest::Error) -> bool {
    find_web_read_error(error).is_none()
        && (error.is_timeout() || error.is_connect() || error.is_request())
}

fn transport_error(error: reqwest::Error) -> WebReadError {
    // Do not include request URLs, query strings, response bodies or raw
    // resolver diagnostics in messages persisted with tool results.
    if let Some(error) = find_web_read_error(&error) {
        return error;
    }
    if error.is_timeout() {
        WebReadError::new("WEB_READ_TIMEOUT", "The public URL request timed out.")
    } else {
        WebReadError::new(
            "WEB_READ_TRANSPORT",
            "Could not complete the public URL request.",
        )
    }
}

#[cfg(test)]
pub(super) fn loopback_fixture_client(address: SocketAddr) -> Client {
    configure_client_builder(Client::builder().no_proxy())
        .resolve("public-read.example.com", address)
        .build()
        .unwrap()
}

#[cfg(test)]
pub(super) fn proxy_fixture_client(proxy_url: &str, allowed_proxy_hosts: &[&str]) -> Client {
    let hosts = allowed_proxy_hosts
        .iter()
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .collect();
    configure_client_builder(Client::builder().no_proxy())
        .proxy(reqwest::Proxy::all(proxy_url).unwrap())
        .dns_resolver(Arc::new(PublicDns::with_proxy_hosts(hosts)))
        .build()
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_public_destination_policy_excludes_nonpublic_addresses() {
        for address in [
            "0.0.0.0",
            "10.0.0.1",
            "100.65.0.1",
            "127.0.0.1",
            "169.254.1.2",
            "172.16.0.1",
            "192.168.1.1",
            "198.18.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "64:ff9b::1",
            "fc00::1",
            "fe80::1",
            "ff02::1",
            "2001:db8::1",
            "2002::1",
        ] {
            assert!(!public_address(address.parse().unwrap()), "{address}");
        }
        for address in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
            assert!(public_address(address.parse().unwrap()), "{address}");
        }
        let mixed = ["1.1.1.1:0".parse().unwrap(), "127.0.0.1:0".parse().unwrap()];
        assert_eq!(public_answers(mixed.into_iter()), Err(PUBLIC_ONLY));
    }
}
