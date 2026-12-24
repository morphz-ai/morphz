//! Shared outbound HTTP proxy policy.
//!
//! System proxy discovery is the default. Operators may bypass it globally or
//! for one traffic class without forcing unrelated Provider and Mesh requests
//! onto the same route.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpProxyMode {
    System,
    Direct,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpProxyScope {
    Provider,
    OAuth,
    Coordination,
    WebRead,
}

pub const GLOBAL_PROXY_MODE_ENV: &str = "MORPHZ_HTTP_PROXY_MODE";
pub const PROVIDER_PROXY_MODE_ENV: &str = "MORPHZ_PROVIDER_PROXY_MODE";
pub const OAUTH_PROXY_MODE_ENV: &str = "MORPHZ_OAUTH_PROXY_MODE";
pub const COORDINATION_PROXY_MODE_ENV: &str = "MORPHZ_COORDINATION_PROXY_MODE";
pub const WEB_READ_PROXY_MODE_ENV: &str = "MORPHZ_WEB_READ_PROXY_MODE";

impl HttpProxyScope {
    fn override_envs(self) -> &'static [&'static str] {
        match self {
            Self::Provider => &[PROVIDER_PROXY_MODE_ENV],
            Self::OAuth => &[OAUTH_PROXY_MODE_ENV, PROVIDER_PROXY_MODE_ENV],
            Self::Coordination => &[COORDINATION_PROXY_MODE_ENV],
            Self::WebRead => &[WEB_READ_PROXY_MODE_ENV],
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Provider => "Provider",
            Self::OAuth => "OAuth",
            Self::Coordination => "Cognitive Coordination",
            Self::WebRead => "Public Web Read",
        }
    }

    fn primary_override_env(self) -> &'static str {
        self.override_envs()[0]
    }
}

fn parse_proxy_mode(value: &str) -> Option<HttpProxyMode> {
    match value.trim().to_ascii_lowercase().as_str() {
        "system" => Some(HttpProxyMode::System),
        "direct" => Some(HttpProxyMode::Direct),
        _ => None,
    }
}

pub fn configured_proxy_mode(scope: HttpProxyScope) -> HttpProxyMode {
    for variable in scope
        .override_envs()
        .iter()
        .copied()
        .chain(std::iter::once(GLOBAL_PROXY_MODE_ENV))
    {
        let Some(value) = std::env::var_os(variable) else {
            continue;
        };
        let value = value.to_string_lossy();
        if let Some(mode) = parse_proxy_mode(&value) {
            return mode;
        }
        tracing::warn!(
            variable,
            value = %value,
            scope = scope.label(),
            event_code = "runtime.http_proxy_mode_invalid",
            "Ignoring an invalid HTTP proxy mode; expected 'system' or 'direct'"
        );
    }
    HttpProxyMode::System
}

fn is_local_or_lan_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || (a == 100 && (64..=127).contains(&b))
}

fn is_local_or_lan_ipv6(ip: std::net::Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_local_or_lan_ipv4(mapped);
    }
    let first = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || (first & 0xfe00) == 0xfc00
        || (first & 0xffc0) == 0xfe80
}

/// True for loopback, private/LAN, CGNAT/Tailscale, link-local, single-label,
/// `.localhost`, `.local`, `.lan`, `.home.arpa`, and `.internal` endpoints that
/// must never be routed through a system HTTP proxy.
pub fn is_local_or_loopback_endpoint(endpoint: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(endpoint) else {
        return false;
    };
    match url.host() {
        Some(url::Host::Ipv4(ip)) => is_local_or_lan_ipv4(ip),
        Some(url::Host::Ipv6(ip)) => is_local_or_lan_ipv6(ip),
        Some(url::Host::Domain(domain)) => {
            let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
            !normalized.is_empty()
                && (!normalized.contains('.')
                    || normalized == "localhost"
                    || normalized == "home.arpa"
                    || [
                        ".localhost",
                        ".local",
                        ".lan",
                        ".home.arpa",
                        ".internal",
                    ]
                    .iter()
                    .any(|suffix| normalized.ends_with(suffix)))
        }
        None => false,
    }
}

pub fn client_builder(scope: HttpProxyScope) -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder();
    match configured_proxy_mode(scope) {
        HttpProxyMode::System => builder,
        HttpProxyMode::Direct => builder.no_proxy(),
    }
}

pub fn client_builder_for_endpoint(
    scope: HttpProxyScope,
    endpoint: &str,
) -> reqwest::ClientBuilder {
    if is_local_or_loopback_endpoint(endpoint) {
        reqwest::Client::builder().no_proxy()
    } else {
        client_builder(scope)
    }
}

/// Build one HTTP client without allowing platform proxy discovery to abort
/// the Runtime. Some host APIs (notably macOS SystemConfiguration in a
/// restricted or headless process) can fail by panicking inside Reqwest. That
/// is a transport-configuration error, not permission to silently switch the
/// operator to direct traffic.
pub fn build_client(
    builder: reqwest::ClientBuilder,
    scope: HttpProxyScope,
) -> Result<reqwest::Client, String> {
    guarded_client_build(scope, || builder.build())
}

fn guarded_client_build<T, E>(
    scope: HttpProxyScope,
    build: impl FnOnce() -> Result<T, E>,
) -> Result<T, String>
where
    E: std::fmt::Display,
{
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(build))
        .map_err(|_| {
            format!(
                "{} system proxy discovery failed; fix the host proxy service, or explicitly set {}=direct if direct routing is intended",
                scope.label(),
                scope.primary_override_env(),
            )
        })?
        .map_err(|error| format!("{} HTTP client configuration failed: {error}", scope.label()))
}

pub fn proxy_failure_hint(scope: HttpProxyScope, endpoint: &str) -> Option<String> {
    if is_local_or_loopback_endpoint(endpoint) {
        return None;
    }
    (configured_proxy_mode(scope) == HttpProxyMode::System).then(|| {
        format!(
            "{} uses the system proxy; if '{endpoint}' must be reached directly, add its host (or '.local') to NO_PROXY, or set {}=direct",
            scope.label(),
            scope.primary_override_env(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_mode_parser_accepts_only_explicit_routes() {
        assert_eq!(parse_proxy_mode("system"), Some(HttpProxyMode::System));
        assert_eq!(parse_proxy_mode(" DIRECT "), Some(HttpProxyMode::Direct));
        assert_eq!(parse_proxy_mode("off"), None);
        assert_eq!(parse_proxy_mode(""), None);
    }

    #[test]
    fn platform_proxy_panics_become_actionable_errors_without_silent_direct_fallback() {
        let error = guarded_client_build(HttpProxyScope::OAuth, || -> Result<(), &str> {
            panic!("simulated platform proxy failure")
        })
        .unwrap_err();

        assert!(error.contains("OAuth system proxy discovery failed"));
        assert!(error.contains("MORPHZ_OAUTH_PROXY_MODE=direct"));
    }

    #[test]
    fn local_and_loopback_endpoints_bypass_system_proxy() {
        for local in [
            "http://localhost:8317/v1",
            "http://127.0.0.1:18089",
            "http://[::1]:8080",
            "http://0.0.0.0:8080",
            "http://[::]:8080",
            "http://sub.localhost:3000",
            "http://mini-m4.local:8808",
            "http://169.254.1.2/",
            "http://192.168.1.50:8317/v1",
            "http://10.0.0.8:11434/v1",
            "http://172.16.0.5:8080",
            "http://100.64.0.12:8080",
            "http://[fd00::1]:8080",
            "http://[::ffff:192.168.1.50]:8080",
            "http://router.lan:8080",
            "http://nas.home.arpa:8080",
            "http://model.internal:8080",
            "http://ollama:11434/v1",
        ] {
            assert!(is_local_or_loopback_endpoint(local), "{local}");
        }
        for remote in [
            "https://api.openai.com/v1",
            "https://api.deepseek.com",
            "https://news.qq.com",
            "https://1.1.1.1/",
            "https://[2606:4700:4700::1111]/",
        ] {
            assert!(!is_local_or_loopback_endpoint(remote), "{remote}");
        }
    }

    #[tokio::test]
    async fn client_builder_for_local_endpoint_reaches_loopback_directly() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await;
            }
        });
        let endpoint = format!("http://127.0.0.1:{}/v1", addr.port());
        let client = build_client(
            client_builder_for_endpoint(HttpProxyScope::Provider, &endpoint),
            HttpProxyScope::Provider,
        )
        .unwrap();
        let response = client.get(&endpoint).send().await.unwrap();
        server.abort();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "ok");
    }
}
