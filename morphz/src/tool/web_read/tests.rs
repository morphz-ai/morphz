use super::*;
use crate::tool::{ReadFileTool, Tool, ToolExecutionRouting};
use flate2::{write::GzEncoder, Compression};
use std::io::Write as _;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ORIGIN: &str = "http://public-read.example.com";
const ARTICLE: &str = include_str!("fixtures/article.html");
const REFERENCE: &str = include_str!("fixtures/reference.html");

struct TestServer {
    address: std::net::SocketAddr,
    requests: Arc<Mutex<Vec<String>>>,
    document_version: Arc<AtomicUsize>,
    capture: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.capture.abort();
    }
}

impl TestServer {
    async fn spawn() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let document_version = Arc::new(AtomicUsize::new(1));
        let seen = requests.clone();
        let version = document_version.clone();
        let flaky_hits = Arc::new(AtomicUsize::new(0));
        let capture = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let requests = seen.clone();
                let version = version.clone();
                let flaky = flaky_hits.clone();
                tokio::spawn(async move {
                    let mut socket = tokio::io::BufReader::new(socket);
                    let mut req = Vec::new();
                    loop {
                        let mut chunk = [0; 1024];
                        let Ok(len) = socket.read(&mut chunk).await else {
                            return;
                        };
                        req.extend_from_slice(&chunk[..len]);
                        if req.ends_with(b"\r\n\r\n") || len == 0 || req.len() >= 8192 {
                            break;
                        }
                    }
                    let req = String::from_utf8(req).unwrap();
                    requests.lock().unwrap().push(req.clone());
                    let path = req.split_whitespace().nth(1).unwrap_or_default();
                    let mut status = "200 OK";
                    let mut headers = "Content-Type: text/html; charset=utf-8\r\n".to_string();
                    let body: Vec<u8> = match path {
                        "/article" => ARTICLE.as_bytes().into(),
                        "/reference" => REFERENCE.as_bytes().into(),
                        "/no-content" => b"<title>Site</title><nav>Menu</nav><div id='app'></div><footer>Copyright</footer><script src='/app.js'></script>".to_vec(),
                        "/login" => b"<title>Sign in</title><form><input type='password'></form>".to_vec(),
                        "/challenge" => b"<title>Just a moment...</title><main>Verify you are human</main>".to_vec(),
                        "/redirect" => {
                            status = "302 Found";
                            headers.push_str("Location: /article\r\nSet-Cookie: upstream=value; Path=/\r\n");
                            Vec::new()
                        }
                        "/public-only-redirect" => {
                            status = "302 Found";
                            headers.push_str("Location: http://localhost/\r\n");
                            Vec::new()
                        }
                        "/redirect-loop" => {
                            status = "302 Found";
                            headers.push_str("Location: /redirect-loop\r\n");
                            Vec::new()
                        }
                        "/paged.txt" => {
                            headers = "Content-Type: text/plain\r\n".into();
                            format!("第{}版\n第二行\n第三行\n", version.load(Ordering::SeqCst)).into_bytes()
                        }
                        "/bounded-range" | "/range-ignored" | "/weak-range" => {
                            let canonical = req.to_ascii_lowercase();
                            let bytes = b"abcdef123456";
                            headers = "Content-Type: text/plain\r\n".into();
                            if path == "/range-ignored" {
                                bytes.to_vec()
                            } else {
                                let current = version.load(Ordering::SeqCst);
                                let expected = format!("if-match: \"r{current}\"");
                                let request_range = canonical.lines().find_map(|line| line.strip_prefix("range: bytes="))
                                    .and_then(|line|line.split_once('-')).and_then(|(a,b)|Some((a.parse::<usize>().ok()?,b.parse::<usize>().ok()?)));
                                if canonical.contains("if-match: ")&&!canonical.lines().any(|line|line==expected) {
                                    status = "412 Precondition Failed";
                                    Vec::new()
                                } else if let Some((a,b))=request_range.filter(|&(a,b)|a<=b&&b<bytes.len()) {
                                    status="206 Partial Content";
                                    let weakness=if path=="/weak-range"{"W/"}else{""};
                                    headers.push_str(&format!("ETag: {weakness}\"r{current}\"\r\nContent-Range: bytes {a}-{b}/{}\r\n",bytes.len()));
                                    bytes[a..=b].to_vec()
                                } else {
                                    status="416 Range Not Satisfiable";
                                    Vec::new()
                                }
                            }
                        }
                        "/gzip" | "/oversized-gzip" => {
                            headers.push_str("Content-Encoding: gzip\r\n");
                            let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
                            if path == "/gzip" {
                                encoder.write_all(ARTICLE.as_bytes()).unwrap();
                            } else {
                                encoder.write_all(&vec![b'x'; MAX_BODY_BYTES + 1]).unwrap();
                            }
                            encoder.finish().unwrap()
                        }
                        "/excessive-size" => vec![b'x'; MAX_BODY_BYTES + 1],
                        "/chunked-limit" => {
                            let socket = socket.get_mut();
                            let head = format!(
                                "HTTP/1.1 200 OK\r\n{headers}Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                            );
                            socket.write_all(head.as_bytes()).await.unwrap();
                            for _ in 0..=(MAX_BODY_BYTES / 1024) {
                                if socket.write_all(b"400\r\n").await.is_err()
                                    || socket.write_all(&[b'x'; 1024]).await.is_err()
                                    || socket.write_all(b"\r\n").await.is_err()
                                {
                                    return;
                                }
                            }
                            let _ = socket.write_all(b"0\r\n\r\n").await;
                            return;
                        }
                        "/rate-limited" => {
                            status = "429 Too Many Requests";
                            headers.push_str("Retry-After: 30\r\n");
                            Vec::new()
                        }
                        "/looks-like-pdf" => {
                            headers = "Content-Type: application/octet-stream\r\n".into();
                            b"%PDF".to_vec()
                        }
                        "/dictionary.mzdct" => {
                            headers = "Content-Type: application/octet-stream\r\n".into();
                            b"DICT\x00alpha,beta".to_vec()
                        }
                        "/real-pdf" => {
                            headers = "Content-Type: application/pdf\r\n".into();
                            crate::tool::resource_read::tests::pdf_fixture()
                        }
                        "/partial" => {
                            status = "206 Partial Content";
                            ARTICLE.as_bytes().into()
                        }
                        "/gb18030" => {
                            let html = ARTICLE.replace("utf-8", "gb18030");
                            headers = "Content-Type: text/html\r\n".into();
                            encoding_rs::GB18030.encode(&html).0.to_vec()
                        }
                        "/dynamic-html" => {
                            let v = version.load(Ordering::SeqCst);
                            let html = if v == 3 {
                                "<html><head><title>Dynamic</title></head><body><main><p>完全不同的新文章内容已经替换了原本的页面正文。</p><p>第二段也是全新的内容。</p></main></body></html>".to_string()
                            } else {
                                format!(
                                    "<html><head><title>Dynamic</title><!-- ts={v} --></head><body><article><h1>动态页面</h1><p>第一段稳定正文内容足够长以供分页测试使用。</p><p>第二段稳定正文内容继续保持完全一致。</p><p>第三段稳定正文内容确保可以顺利续读。</p></article></body></html>"
                                )
                            };
                            headers = "Content-Type: text/html; charset=utf-8\r\n".into();
                            html.into_bytes()
                        }
                        "/docs.md" => {
                            headers = "Content-Type: text/markdown; charset=utf-8\r\n".into();
                            b"# Overview\n\nIntro paragraph.\n\n## Stateless Mode\n\nUse stateless requests here.\n\n### Sub Detail\n\nMore details.\n\n## Other\n\nIgnored section.\n".to_vec()
                        }
                        "/plain.md" => {
                            headers = "Content-Type: text/plain; charset=utf-8\r\n".into();
                            b"# Root\n\n## Install Guide\n\nRun cargo build.\n\n## Usage\n\nRun morphz.\n".to_vec()
                        }
                        "/flaky-503" => {
                            let n = flaky.fetch_add(1, Ordering::SeqCst);
                            if n == 0 {
                                status = "503 Service Unavailable";
                                b"temporarily unavailable".to_vec()
                            } else {
                                ARTICLE.as_bytes().to_vec()
                            }
                        }
                        "/deflate" => {
                            headers.push_str("Content-Encoding: deflate\r\n");
                            let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), Compression::fast());
                            encoder.write_all(ARTICLE.as_bytes()).unwrap();
                            encoder.finish().unwrap()
                        }
                        "/feed.xml" => {
                            headers = "Content-Type: application/xml; charset=utf-8\r\n".into();
                            b"<?xml version=\"1.0\"?><rss><channel><title>Morphz Feed</title></channel></rss>".to_vec()
                        }
                        "/body-only" => {
                            headers = "Content-Type: text/html; charset=utf-8\r\n".into();
                            b"<html><head><title>Company</title></head><body><nav>Top Nav</nav><div class='hero'><div><span>Enterprise AI Platform</span></div></div><footer>Copyright</footer></body></html>".to_vec()
                        }
                        "/undeclared-gb18030" => {
                            headers = "Content-Type: text/plain\r\n".into();
                            encoding_rs::GB18030.encode("中文无声明编码测试内容").0.to_vec()
                        }
                        "/tiny-bad-utf8" => {
                            headers = "Content-Type: text/plain\r\n".into();
                            let mut bytes = "A".repeat(120).into_bytes();
                            bytes.push(0xFF);
                            bytes.extend_from_slice(b" tail");
                            bytes
                        }
                        _ => {
                            status = "404 Not Found";
                            Vec::new()
                        }
                    };
                    let head = format!(
                        "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len(),
                    );
                    let socket = socket.get_mut();
                    if socket.write_all(head.as_bytes()).await.is_ok() {
                        let _ = socket.write_all(&body).await;
                    }
                });
            }
        });
        Self {
            address,
            requests,
            document_version,
            capture,
        }
    }

    fn tool(&self) -> ReadFileTool {
        ReadFileTool::default().with_http_fixture(self.address)
    }

    fn request_count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

async fn read(tool: &ReadFileTool, input: serde_json::Value) -> serde_json::Value {
    let result = tool.execute_result(&input.to_string()).await.unwrap();
    assert!(result.model_attachments.is_empty());
    serde_json::from_str(&result.text).unwrap()
}

#[tokio::test]
async fn public_custom_format_uses_the_same_registered_decoder_and_refuses_it_without_registration()
{
    let server = TestServer::spawn().await;
    let url = serde_json::json!({"url":format!("{ORIGIN}/dictionary.mzdct")});
    assert!(server
        .tool()
        .execute_result(&url.to_string())
        .await
        .unwrap_err()
        .to_string()
        .contains("WEB_READ_UNSUPPORTED_TYPE"));
    let decoder = crate::tool::resource_read::tests::TestDictionaryDecoder;
    let decoders =
        crate::tool::resource_read::Decoders::new(vec![std::sync::Arc::new(decoder)]).unwrap();
    let tool = server.tool().with_decoders(decoders);
    let first = read(&tool, url).await;
    assert_eq!(first["content"]["word"], "alpha");
    let second = read(&tool, first["next"].clone()).await;
    assert_eq!(second["content"]["word"], "beta");
    assert_eq!(second["complete"], true);
    assert_eq!(server.request_count(), 3);
}

#[tokio::test]
async fn public_article_and_technical_reference_keep_structure_without_loading_resources() {
    let server = TestServer::spawn().await;
    let tool = server.tool();
    let article = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/redirect")}),
    )
    .await;
    assert_eq!(article["requested_url"], format!("{ORIGIN}/redirect"));
    assert_eq!(article["final_url"], format!("{ORIGIN}/article"));
    assert_eq!(article["title"], "耐心阅读");
    assert_eq!(article["author"], "张三");
    assert!(article["observed_at"]
        .as_str()
        .unwrap()
        .parse::<DateTime<Utc>>()
        .is_ok());
    let text = article["markdown"].as_str().unwrap();
    assert!(text.contains("这是原文"), "{text}");
    assert!(text.contains(&format!("{ORIGIN}/reference")), "{text}");
    assert!(!text.contains("网站页脚") && !text.contains("导览菜单") && !text.contains("<script"));
    assert!(
        !text.contains("javascript:") && !text.contains("site-only.png"),
        "{text}"
    );
    assert_eq!(article["complete"], true);
    assert!(article["next_cursor"].is_null());

    let tech = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/reference")}),
    )
    .await;
    let text = tech["markdown"].as_str().unwrap();
    for expected in [
        "##",
        "Retry-After",
        "`",
        "retry_after",
        "|",
        "Retry once",
        "Keep the original key",
    ] {
        assert!(text.contains(expected), "missing {expected} in {text}");
    }
    assert!(!text.contains("Reference menus"));
    assert_eq!(server.request_count(), 3);
    for request in server.requests.lock().unwrap().iter() {
        let lower = request.to_ascii_lowercase();
        assert!(request.starts_with("GET "));
        for header in ["\ncookie:", "\nauthorization:", "\nreferer:"] {
            assert!(!lower.contains(header));
        }
    }
}

#[tokio::test]
async fn continuations_use_one_snapshot_and_refuse_wrong_scope_and_tampering() {
    let server = TestServer::spawn().await;
    let tool = server.tool();
    let url = format!("{ORIGIN}/paged.txt");
    let first = read(&tool, serde_json::json!({"url": url, "limit": 4})).await;
    assert_eq!(first["text"], "第1版\n");
    assert_eq!(first["complete"], false);
    assert_eq!(server.request_count(), 1);
    let cursor = first["next_cursor"].as_str().unwrap();
    server.document_version.store(2, Ordering::SeqCst);
    let next = serde_json::json!({"url": url, "cursor": cursor, "limit": 4});
    let mut page = read(&tool, next.clone()).await;
    assert_eq!(page["text"], "第二行\n");
    assert_eq!(page["observed_at"], first["observed_at"]);
    assert_eq!(page["start_byte"], first["end_byte"]);
    page = read(
        &tool,
        serde_json::json!({"url": url, "cursor": page["next_cursor"], "limit": 4}),
    )
    .await;
    assert_eq!(page["text"], "第三行\n");
    assert_eq!(page["complete"], true);
    assert!(page["next_cursor"].is_null());
    let altered = cursor
        .split_once('.')
        .map(|(id, rest)| {
            let (_off, tail) = rest.split_once('.').unwrap();
            format!("{id}.0.{tail}")
        })
        .unwrap();
    // Changing limit or switching auto <-> text on a cached continuation succeeds with zero extra requests.
    let resized = read(
        &tool,
        serde_json::json!({"url": url, "cursor": cursor, "limit": 5, "view": "text"}),
    )
    .await;
    assert_eq!(resized["text"], "第二行\n");
    assert_eq!(server.request_count(), 1);
    for invalid in [
        serde_json::json!({"url": url, "cursor": altered, "limit": 4}),
        serde_json::json!({"url": format!("{ORIGIN}/article"), "cursor": cursor, "limit": 4}),
        serde_json::json!({"url": url, "cursor": "bad-cursor", "limit": 4}),
    ] {
        let error = tool.execute_result(&invalid.to_string()).await.unwrap_err();
        assert!(error.to_string().contains(BAD_CURSOR.code), "{error}");
    }
    let other_principal = crate::tool::CURRENT_PRINCIPAL_ID
        .scope(
            Some("other-principal".into()),
            tool.execute_result(&next.to_string()),
        )
        .await
        .unwrap_err();
    assert!(other_principal.to_string().contains(BAD_CURSOR.code));
    let other_session = crate::tool::CURRENT_SESSION_ID
        .scope(
            "other-session".into(),
            tool.execute_result(&next.to_string()),
        )
        .await
        .unwrap_err();
    assert!(other_session.to_string().contains(BAD_CURSOR.code));
    assert_eq!(server.request_count(), 1);
    let fresh = read(&tool, serde_json::json!({"url": url, "limit": 4})).await;
    assert_eq!(fresh["text"], "第2版\n");
    assert_eq!(server.request_count(), 2);
}

#[tokio::test]
async fn refusals_do_not_return_html_or_fetch_a_second_target() {
    let server = TestServer::spawn().await;
    let tool = server.tool();
    for (path, code, attempts) in [
        ("/public-only-redirect", "WEB_READ_PUBLIC_ONLY", 1),
        ("/login", "WEB_READ_LOGIN_REQUIRED", 1),
        ("/challenge", "WEB_READ_ACCESS_DENIED", 1),
        ("/no-content", "WEB_READ_NO_CONTENT", 1),
        ("/looks-like-pdf", "WEB_READ_UNSUPPORTED_TYPE", 1),
        ("/rate-limited", "WEB_READ_RATE_LIMITED", 1),
        ("/excessive-size", "WEB_READ_LIMIT", 1),
        ("/chunked-limit", "WEB_READ_LIMIT", 1),
        ("/oversized-gzip", "WEB_READ_LIMIT", 1),
        ("/partial", "WEB_READ_HTTP_ERROR", 1),
        ("/redirect-loop", "WEB_READ_REDIRECT_LIMIT", 11),
    ] {
        let before = server.request_count();
        let error = tool
            .execute_result(&serde_json::json!({"url": format!("{ORIGIN}{path}")}).to_string())
            .await
            .unwrap_err();
        assert!(error.to_string().starts_with(code), "{path}: {error}");
        assert_eq!(server.request_count(), before + attempts, "{path}");
    }
}

#[tokio::test]
async fn supported_encodings_deliver_the_same_chinese_body() {
    let server = TestServer::spawn().await;
    let tool = server.tool();
    let original = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/article")}),
    )
    .await;
    for path in ["/gzip", "/gb18030"] {
        let item = read(&tool, serde_json::json!({"url": format!("{ORIGIN}{path}")})).await;
        assert_eq!(item["markdown"], original["markdown"]);
        assert_eq!(item["title"], original["title"]);
    }
    assert_eq!(server.request_count(), 3);
}

#[tokio::test]
async fn direct_pdf_url_reuses_the_page_decoder_and_pins_remote_bytes() {
    let server = TestServer::spawn().await;
    let tool = server.tool();
    let first = read(
        &tool,
        serde_json::json!({"url":format!("{ORIGIN}/real-pdf"),"view":"text","select":{"page":1}}),
    )
    .await;
    assert!(first["content"]["text"]
        .as_str()
        .unwrap()
        .contains("first page"));
    assert_eq!(server.request_count(), 1);
    let second = read(&tool, first["next"].clone()).await;
    assert!(second["content"]["text"]
        .as_str()
        .unwrap()
        .contains("Second page evidence"));
    assert_eq!(first["ref"], second["ref"]);
    assert_eq!(server.request_count(), 2);
    let mut stale = first["next"].clone();
    stale["ref"]["revision"] = serde_json::json!("sha256:stale");
    assert!(tool
        .execute_result(&stale.to_string())
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_VERSION_CHANGED"));
}

#[tokio::test]
async fn public_byte_windows_require_matching_strong_ranges_and_never_download_a_whole_fallback() {
    let server = TestServer::spawn().await;
    let tool = server.tool();
    let first=read(&tool,serde_json::json!({"url":format!("{ORIGIN}/bounded-range"),"view":"bytes","select":{"byte_offset":3,"limit":2}})).await;
    assert_eq!(first["content"]["hex"], "6465");
    assert_eq!(server.request_count(), 2);
    let requests = server.requests.lock().unwrap().clone();
    assert!(requests[0]
        .to_ascii_lowercase()
        .contains("range: bytes=0-0"));
    assert!(requests[1]
        .to_ascii_lowercase()
        .contains("if-match: \"r1\""));
    assert!(requests[1]
        .to_ascii_lowercase()
        .contains("range: bytes=3-4"));
    server.document_version.store(2, Ordering::SeqCst);
    assert!(tool
        .execute_result(&first["next"].to_string())
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_VERSION_CHANGED"));
    assert_eq!(server.request_count(), 3);
    for location in ["range-ignored", "weak-range"] {
        let error = tool
            .execute_result(
                &serde_json::json!({"url":format!("{ORIGIN}/{location}"),"view":"bytes"})
                    .to_string(),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("WEB_READ_RANGE_UNAVAILABLE"));
    }
    assert_eq!(server.request_count(), 5);
}

#[tokio::test]
async fn network_restriction_applies_before_the_first_request() {
    let server = TestServer::spawn().await;
    let args = serde_json::json!({"url": format!("{ORIGIN}/article"), "approval_scope":"session"})
        .to_string();
    let tool = ReadFileTool::new(Arc::new(crate::permission::PermissionConfig {
        mode: crate::permission::PermissionMode::RequestApproval,
        network: false,
        ..Default::default()
    }))
    .with_http_fixture(server.address);
    let requirement = tool.approval_requirement(&args).unwrap().unwrap();
    assert!(requirement.requested.network);
    assert_eq!(
        requirement.requested_scope,
        crate::approval::ApprovalScope::Once
    );
    assert!(tool.execute_result(&args).await.is_err());
    assert_eq!(server.request_count(), 0);
}

// Optional acceptance probe. CI's deterministic fixtures do not depend on
// the live web, and no network request occurs without explicit opt-in.
#[tokio::test]
#[ignore = "uses live publicly accessible websites"]
async fn live_public_pages_preserve_chinese_technical_docs_and_text() {
    let tool = ReadFileTool::default();
    for (url, field, expected) in [
        (
            "https://www.runoob.com/rust/rust-intro.html",
            "markdown",
            "Rust",
        ),
        (
            "https://doc.rust-lang.org/std/option/",
            "markdown",
            "Option",
        ),
        ("https://www.rfc-editor.org/rfc/rfc20.txt", "text", "ASCII"),
    ] {
        let value = read(&tool, serde_json::json!({"url": url, "limit": 12000})).await;
        let body = value[field]
            .as_str()
            .unwrap_or_else(|| panic!("{url}: wrong output type"));
        assert!(
            body.contains(expected),
            "{url}: first page did not contain {expected}"
        );
        assert!(value["final_url"].as_str().unwrap().starts_with("https://"));
        if url.contains("runoob.com") {
            assert!(body
                .chars()
                .any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)));
        }
        if url.contains("rust-lang.org") {
            assert!(
                body.contains('`'),
                "The technical reference lost all code markup"
            );
        }
        eprintln!(
            "{url}: {field}, {} bytes, complete={}",
            body.len(),
            value["complete"]
        );
    }
}

#[test]
fn arguments_select_the_backend_without_mixing_file_or_web_fields() {
    let tool = ReadFileTool::default();
    assert_eq!(
        tool.execution_routing_for_arguments(&format!(r#"{{"url":"{ORIGIN}"}}"#))
            .unwrap(),
        ToolExecutionRouting::PublicWebRead
    );
    assert_eq!(
        tool.execution_routing_for_arguments(r#"{"path":"main.rs"}"#)
            .unwrap(),
        ToolExecutionRouting::ThreadTarget
    );
    for raw in [
        r#"{"url":"http://localhost/"}"#,
        r#"{"url":"https://example.com:8080/"}"#,
        r#"{"url":"https://username:password@example.com/"}"#,
        r#"{"url":"file:///public/readme.txt"}"#,
        r#"{"url":"https://example.com","path":"morphz://attachment/event/aid"}"#,
        r#"{"url":"https://example.com","headers":{"Cookie":"secret"}}"#,
        r#"{"url":"https://example.com","start_line":2}"#,
        r#"{"url":"https://example.com","limit":0}"#,
        r#"{"path":"main.rs","cursor":"not-a-cursor","offset":1}"#,
    ] {
        assert!(tool.execution_routing_for_arguments(raw).is_err(), "{raw}");
    }
}

#[test]
fn uri_alias_routes_public_urls_and_attachment_uris_without_weakening_validation() {
    let tool = ReadFileTool::default();
    let public_uri = format!(r#"{{"uri":"{ORIGIN}/docs"}}"#);
    assert_eq!(
        tool.execution_routing_for_arguments(&public_uri).unwrap(),
        ToolExecutionRouting::PublicWebRead
    );
    assert!(web_args(&public_uri).unwrap().is_some());
    assert!(crate::tool::parse_file_read_args(&public_uri).is_none());

    for attachment_call in [
        r#"{"uri":"morphz://attachment/event/aid","view":"image","select":{"crop":[770,380,410,260]}}"#,
        r#"{"url":"morphz://attachment/event/aid","view":"image"}"#,
    ] {
        assert_eq!(
            tool.execution_routing_for_arguments(attachment_call)
                .unwrap(),
            ToolExecutionRouting::ResourceHost,
            "{attachment_call}"
        );
        assert!(
            tool.approval_requirement(attachment_call)
                .unwrap()
                .is_none(),
            "{attachment_call}"
        );
        assert!(web_args(attachment_call).unwrap().is_none());
        let parsed = crate::tool::parse_file_read_args(attachment_call).unwrap();
        assert_eq!(parsed.path, "morphz://attachment/event/aid");
    }

    for invalid in [
        r#"{"uri":"http://localhost/"}"#,
        r#"{"uri":"file:///public/readme.txt"}"#,
        r#"{"uri":"https://username:password@example.com/"}"#,
        r#"{"uri":"morphz://attachment/../secret"}"#,
        r#"{"uri":"main.rs"}"#,
        r#"{"uri":"https://example.com/","url":"https://example.com/"}"#,
        r#"{"uri":"morphz://attachment/event/aid","path":"main.rs"}"#,
        r#"{"uri":"morphz://attachment/event/aid","ref":{"source":"attachment","id":"morphz://attachment/event/aid"}}"#,
        r#"{"uri":"morphz://attachment/event/aid","headers":{"Cookie":"secret"}}"#,
        r#"{"uri":"morphz://attachment/event/aid","start_line":2}"#,
    ] {
        assert!(
            tool.execution_routing_for_arguments(invalid).is_err(),
            "{invalid}"
        );
        assert!(tool.approval_requirement(invalid).is_err(), "{invalid}");
        assert!(
            crate::tool::parse_file_read_args(invalid).is_none(),
            "{invalid}"
        );
    }
}

#[test]
fn native_url_references_cannot_supply_transport_credentials() {
    let tool = ReadFileTool::default();
    for raw in [
        r#"{"ref":{"source":"url","id":"https://example.com/a","cookies":"session"}}"#,
        r#"{"ref":{"source":"url","id":"https://example.com/a"},"select":{"proxy":"https://example.com"}}"#,
        r#"{"ref":{"source":"url","id":"https://example.com/a"},"path":"."}"#,
        r#"{"ref":{"source":"attachment","id":"invalid"}}"#,
    ] {
        assert!(tool.execution_routing_for_arguments(raw).is_err(), "{raw}");
    }
}

#[test]
fn markdown_pages_preserve_blocks_and_fragment_only_oversized_ones() {
    let body = "# 标题\n\n第一段正文。\n\n```rust\nlet a = 1;\n```\n\n第二段正文。";
    let parsed = content::extract(
        "<html><main><h1>标题</h1><p>第一段正文。</p><pre><code class='language-rust'>let a = 1;</code></pre><p>第二段正文。</p></main></html>".as_bytes().to_vec(),
        &mime::TEXT_HTML, &Url::parse(ORIGIN).unwrap(), http::ContentEncoding::Identity,
    ).unwrap();
    let mut offset = 0;
    let mut parts = String::new();
    while offset < parsed.body.len() {
        let (end, fragment) = page_end(&parsed.body, &parsed.boundaries, offset, 32).unwrap();
        assert!(!fragment, "{} {}", offset, &parsed.body[offset..end]);
        assert!(end > offset);
        parts.push_str(&parsed.body[offset..end]);
        offset = end;
    }
    assert_eq!(parts, parsed.body);
    for line in body
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('`'))
    {
        assert!(parts.contains(line), "{line}: {parts}");
    }
    let long = "界".repeat(MAX_PAGE_BYTES / 3 + 1);
    let (end, fragment) = page_end(&long, &[], 0, MAX_PAGE_BYTES).unwrap();
    assert_eq!(end, MAX_PAGE_BYTES);
    assert!(fragment);
}

#[test]
fn selecting_a_heading_returns_its_subsections_but_not_neighboring_sections() {
    let body="# Intro\n\nIntro body.\n\n## Wanted\n\nSelected facts.\n\n### Detail\n\nAlso selected.\n\n## Neighbor\n\nNot selected.";
    let extracted = content::Extracted {
        body: body.into(),
        markdown: true,
        title: Some("Title".into()),
        author: None,
        published_at: None,
        boundaries: vec![],
    };
    let section = content::section(extracted, Some("Wanted")).unwrap();
    assert!(section.body.starts_with("## Wanted"));
    assert!(section.body.contains("Also selected"));
    assert!(!section.body.contains("Not selected"));
}

#[tokio::test]
async fn transient_connection_reset_retries_once_and_succeeds() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen = attempts.clone();
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let n = seen.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                // Close immediately without HTTP response to simulate a transient reset.
                drop(socket);
                continue;
            }
            let mut socket = tokio::io::BufReader::new(socket);
            let mut req = Vec::new();
            loop {
                let mut chunk = [0; 1024];
                let Ok(len) = socket.read(&mut chunk).await else {
                    return;
                };
                if len == 0 {
                    return;
                }
                req.extend_from_slice(&chunk[..len]);
                if req.ends_with(b"\r\n\r\n") || req.len() >= 8192 {
                    break;
                }
            }
            let body = ARTICLE.as_bytes();
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let socket = socket.get_mut();
            let _ = socket.write_all(head.as_bytes()).await;
            let _ = socket.write_all(body).await;
        }
    });
    let tool = ReadFileTool::default().with_http_fixture(address);
    let article = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/article")}),
    )
    .await;
    server.abort();
    assert_eq!(article["title"], "耐心阅读");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn proxy_routes_public_urls_while_blocking_private_targets_before_proxy() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let proxy_hits = Arc::new(AtomicUsize::new(0));
    let seen = proxy_hits.clone();
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let mut socket = tokio::io::BufReader::new(socket);
            let mut req = Vec::new();
            loop {
                let mut chunk = [0; 1024];
                let Ok(len) = socket.read(&mut chunk).await else {
                    return;
                };
                if len == 0 {
                    return;
                }
                req.extend_from_slice(&chunk[..len]);
                if req.ends_with(b"\r\n\r\n") || req.len() >= 8192 {
                    break;
                }
            }
            seen.fetch_add(1, Ordering::SeqCst);
            let req = String::from_utf8_lossy(&req);
            assert!(
                req.starts_with(&format!("GET {ORIGIN}/article HTTP/1.1")),
                "unexpected proxy request: {req}"
            );
            let body = ARTICLE.as_bytes();
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let socket = socket.get_mut();
            let _ = socket.write_all(head.as_bytes()).await;
            let _ = socket.write_all(body).await;
        }
    });

    let proxy_url = format!("http://{address}");
    let reader = WebReader {
        fixture: Some(http::proxy_fixture_client(&proxy_url, &["localhost"])),
        ..Default::default()
    };
    let context = ApprovalContext::default();
    let config = crate::permission::PermissionConfig {
        network: true,
        ..Default::default()
    };
    let permissions = crate::permission::PermissionBroker::new(
        Arc::new(crate::permission::PermissionProfile::from_config(&config).unwrap()),
        Arc::new(crate::approval::DenyAllApprovalProvider::new("test")),
    );

    for blocked in ["http://localhost/", "http://127.0.0.1/"] {
        let err = match web_args(&serde_json::json!({"url": blocked}).to_string()) {
            Err(err) => err,
            Ok(_) => panic!("{blocked} should be rejected"),
        };
        assert!(
            err.to_string().contains("WEB_READ_PUBLIC_ONLY"),
            "{blocked}: {err}"
        );
    }
    assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);

    let args = web_args(&serde_json::json!({"url": format!("{ORIGIN}/article")}).to_string())
        .unwrap()
        .unwrap();
    let result = reader
        .read_result(
            args,
            &context,
            &permissions,
            1024 * 1024,
            resource_read::Decoders::default(),
        )
        .await
        .unwrap();
    server.abort();
    let parsed: serde_json::Value = serde_json::from_str(&result.text).unwrap();
    assert_eq!(parsed["title"], "耐心阅读");
    assert_eq!(proxy_hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn public_dns_allows_only_configured_proxy_hosts_to_resolve_loopback() {
    use reqwest::dns::{Name, Resolve};
    let mut hosts = std::collections::HashSet::new();
    hosts.insert("localhost".to_string());
    let resolver = http::PublicDns::with_proxy_hosts(hosts);

    let allowed: Name = "localhost".parse().unwrap();
    let resolved: Vec<_> = resolver.resolve(allowed).await.unwrap().collect();
    assert!(!resolved.is_empty());

    let denied: Name = "example.local".parse().unwrap();
    let err = match resolver.resolve(denied).await {
        Err(err) => err,
        Ok(_) => panic!("example.local should be denied"),
    };
    assert!(err.to_string().contains("WEB_READ_PUBLIC_ONLY"), "{err}");

    let strict = http::PublicDns::strict();
    let localhost: Name = "localhost".parse().unwrap();
    let err = match strict.resolve(localhost).await {
        Err(err) => err,
        Ok(_) => panic!("localhost should be denied in strict mode"),
    };
    assert!(err.to_string().contains("WEB_READ_PUBLIC_ONLY"), "{err}");
}

#[tokio::test]
async fn concurrent_public_url_reads_do_not_fail_with_busy() {
    let server = TestServer::spawn().await;
    let tool = Arc::new(server.tool());
    let mut handles = Vec::new();
    for _ in 0..16 {
        let tool = Arc::clone(&tool);
        let input = serde_json::json!({"url": format!("{ORIGIN}/article")}).to_string();
        handles.push(tokio::spawn(async move {
            let result = tool.execute_result(&input).await?;
            let parsed: serde_json::Value = serde_json::from_str(&result.text)?;
            assert_eq!(parsed["title"], "耐心阅读");
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
        }));
    }
    for handle in handles {
        handle.await.unwrap().unwrap();
    }
    assert_eq!(server.request_count(), 16);
}

#[tokio::test]
async fn continuation_recovers_after_cache_loss_and_detects_real_content_changes() {
    let server = TestServer::spawn().await;
    let url = format!("{ORIGIN}/dynamic-html");
    let tool1 = server.tool();
    let first = read(&tool1, serde_json::json!({"url": url, "limit": 24})).await;
    assert_eq!(first["complete"], false);
    assert_eq!(server.request_count(), 1);

    // Simulate runtime restart with a brand-new empty SnapshotCache and a
    // changed HTML comment timestamp (raw sha256 changes, extracted body does not).
    server.document_version.store(2, Ordering::SeqCst);
    let tool2 = server.tool();
    let second = read(&tool2, first["next"].clone()).await;
    assert_eq!(second["start_byte"], first["end_byte"]);
    let mut combined = String::new();
    combined.push_str(first["markdown"].as_str().unwrap());
    combined.push_str(second["markdown"].as_str().unwrap());
    let mut cursor = second["next"].clone();
    while !cursor.is_null() {
        let page = read(&tool2, cursor).await;
        combined.push_str(page["markdown"].as_str().unwrap());
        cursor = page["next"].clone();
    }
    assert!(combined.contains("第一段稳定正文内容"));
    assert!(combined.contains("第二段稳定正文内容"));
    assert!(combined.contains("第三段稳定正文内容"));
    assert_eq!(server.request_count(), 2);

    // If the extracted article body genuinely changes, refuse to splice mismatched offsets.
    server.document_version.store(3, Ordering::SeqCst);
    let tool3 = server.tool();
    let err = tool3
        .execute_result(&first["next"].to_string())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("READ_VERSION_CHANGED"), "{err}");
}

#[tokio::test]
async fn markdown_heading_flaky_503_deflate_xml_body_fallback_and_encodings_work() {
    let server = TestServer::spawn().await;
    let tool = server.tool();

    // text/markdown and text/plain .md both support heading selection (case-insensitive).
    let md = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/docs.md"), "select": {"heading": "stateless mode"}}),
    )
    .await;
    let md_body = md["markdown"].as_str().unwrap();
    assert!(md_body.contains("Use stateless requests here."));
    assert!(md_body.contains("More details."));
    assert!(!md_body.contains("Ignored section."));

    let plain_md = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/plain.md"), "select": {"heading": "Install Guide"}}),
    )
    .await;
    assert!(plain_md["markdown"]
        .as_str()
        .unwrap()
        .contains("cargo build"));

    // Transient 503 retries and succeeds.
    let before = server.request_count();
    let recovered = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/flaky-503")}),
    )
    .await;
    assert_eq!(recovered["title"], "耐心阅读");
    assert_eq!(server.request_count(), before + 2);

    // Deflate encoding and XML text support.
    let deflated = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/deflate")}),
    )
    .await;
    assert_eq!(deflated["title"], "耐心阅读");

    let xml = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/feed.xml")}),
    )
    .await;
    assert!(xml["text"].as_str().unwrap().contains("Morphz Feed"));

    // Non-article HTML falls back to cleaned <body>.
    let body_only = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/body-only")}),
    )
    .await;
    assert!(body_only["markdown"]
        .as_str()
        .unwrap()
        .contains("Enterprise AI Platform"));

    // Undeclared GB18030 and tiny invalid UTF-8 tail decode gracefully.
    let gb = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/undeclared-gb18030")}),
    )
    .await;
    assert!(gb["text"]
        .as_str()
        .unwrap()
        .contains("中文无声明编码测试内容"));

    let lossy = read(
        &tool,
        serde_json::json!({"url": format!("{ORIGIN}/tiny-bad-utf8")}),
    )
    .await;
    assert!(lossy["text"].as_str().unwrap().contains("tail"));
}
