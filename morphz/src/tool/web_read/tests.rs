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
        let capture = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let requests = seen.clone();
                let version = version.clone();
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
                            headers = "Content-Type: application/pdf\r\n".into();
                            b"%PDF".to_vec()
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
        .map(|(id, rest)| format!("{id}.0.{}", rest.split_once('.').unwrap().1))
        .unwrap();
    for invalid in [
        serde_json::json!({"url": url, "cursor": altered, "limit": 4}),
        serde_json::json!({"url": url, "cursor": cursor, "limit": 5}),
        serde_json::json!({"url": format!("{ORIGIN}/article"), "cursor": cursor, "limit": 4}),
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
        ("/redirect-loop", "WEB_READ_REDIRECT_LIMIT", 5),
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
        r#"{"path":"main.rs","cursor":"not-a-cursor"}"#,
    ] {
        assert!(tool.execution_routing_for_arguments(raw).is_err(), "{raw}");
    }
}

#[test]
fn markdown_pages_preserve_blocks_and_fragment_only_oversized_ones() {
    let body = "# 标题\n\n第一段正文。\n\n```rust\nlet a = 1;\n```\n\n第二段正文。";
    let parsed = content::extract(
        format!("<html><main><h1>标题</h1><p>第一段正文。</p><pre><code class='language-rust'>let a = 1;</code></pre><p>第二段正文。</p></main></html>").into_bytes(),
        &mime::TEXT_HTML, &Url::parse(ORIGIN).unwrap(), false,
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
    let (end, fragment) = page_end(&long, &[], 0, READ_TEXT_MAX_CHARS).unwrap();
    assert_eq!(end, MAX_PAGE_BYTES);
    assert!(fragment);
}
