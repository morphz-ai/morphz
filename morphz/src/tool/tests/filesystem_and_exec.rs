use super::*;

#[async_trait::async_trait]
impl Tool for ReplacementDefinitionTool {
    fn name(&self) -> &str {
        "reentrant-definition"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "replacement".to_string(),
            parameters: serde_json::json!({ "type": "object" }),
        }
    }

    async fn execute(
        &self,
        _arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        Ok(String::new())
    }
}

struct ReentrantDefinitionTool {
    registry: Weak<Registry>,
}

#[async_trait::async_trait]
impl Tool for ReentrantDefinitionTool {
    fn name(&self) -> &str {
        "reentrant-definition"
    }

    fn definition(&self) -> ToolDefinition {
        self.registry
            .upgrade()
            .unwrap()
            .register(Arc::new(ReplacementDefinitionTool));
        ToolDefinition {
            name: self.name().to_string(),
            description: "original".to_string(),
            parameters: serde_json::json!({ "type": "object" }),
        }
    }

    async fn execute(
        &self,
        _arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        Ok(String::new())
    }
}

/// Test helper: explicitly selects the full-access preset.
fn permissive_security() -> Arc<PermissionConfig> {
    Arc::new(PermissionConfig {
        mode: PermissionMode::FullAccess,
        ..PermissionConfig::default()
    })
}

fn jailed_security(root: &Path) -> Arc<PermissionConfig> {
    Arc::new(PermissionConfig {
        mode: PermissionMode::AutoReview,
        workspace_root: root.to_string_lossy().to_string(),
        read_only_outside_workspace: false,
        read_roots: Vec::new(),
        write_roots: Vec::new(),
        network: false,
        ..PermissionConfig::default()
    })
}

fn exec_tool_for_tests(bus: Arc<crate::event::InMemoryEventBus>) -> ExecuteCommandTool {
    ExecuteCommandTool::new_with_configs(
        bus,
        Arc::new(BackgroundTaskConfig::default()),
        permissive_security(),
        30,
    )
}

struct StaticApprovalProvider {
    decision: ApprovalDecision,
    calls: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl ApprovalProvider for StaticApprovalProvider {
    async fn review(
        &self,
        _request: &ApprovalRequest,
    ) -> Result<ApprovalDecision, Box<dyn std::error::Error + Send + Sync>> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        Ok(self.decision.clone())
    }
}

#[cfg(target_os = "macos")]
struct DelayedApprovalProvider {
    delay: tokio::time::Duration,
}

#[cfg(target_os = "macos")]
#[async_trait::async_trait]
impl ApprovalProvider for DelayedApprovalProvider {
    async fn review(
        &self,
        _request: &ApprovalRequest,
    ) -> Result<ApprovalDecision, Box<dyn std::error::Error + Send + Sync>> {
        tokio::time::sleep(self.delay).await;
        Ok(ApprovalDecision::AllowOnce {
            rationale: "测试延迟审批".to_string(),
            risk_tags: Vec::new(),
        })
    }
}

fn hash_from_read(output: &str) -> &str {
    output
        .lines()
        .next()
        .and_then(|header| header.split("sha256=").nth(1))
        .and_then(|tail| tail.strip_suffix(']'))
        .expect("read output should contain sha256 header")
}

#[test]
fn registry_caches_definitions_without_running_tool_code_during_reads() {
    let registry = Arc::new(Registry::new());
    registry.register(Arc::new(ReentrantDefinitionTool {
        registry: Arc::downgrade(&registry),
    }));

    let definitions = registry.definitions();

    assert_eq!(definitions.len(), 1);
    assert_eq!(definitions[0].description, "original");
    assert_eq!(registry.definitions()[0].description, "original");
}

#[test]
fn registry_alias_executes_persisted_name_without_advertising_it() {
    let registry = Arc::new(Registry::new());
    let tool: Arc<dyn Tool> = Arc::new(ReentrantDefinitionTool {
        registry: Arc::downgrade(&registry),
    });
    registry.register(Arc::clone(&tool));
    registry.register_alias("legacy_original", tool);

    assert!(registry.get("legacy_original").is_some());
    assert_eq!(registry.definitions().len(), 1);
    assert_eq!(registry.definitions()[0].name, "reentrant-definition");
}

#[test]
fn task_check_arguments_accept_legacy_wait_secs() {
    let args: CheckTaskAfterArgs = serde_json::from_value(serde_json::json!({
        "task_id": "legacy-task",
        "wait_secs": 45
    }))
    .unwrap();
    assert_eq!(args.task_id, "legacy-task");
    assert_eq!(args.check_after_secs, Some(45));
}

#[tokio::test]
async fn test_file_tools_allow_repeated_reads() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("note.txt");
    let path_str = path.to_str().unwrap().to_string();

    let write_tool = WriteFileTool::new(permissive_security());
    let read_tool = ReadFileTool::new(permissive_security());

    let write_args = serde_json::json!({
        "path": path_str,
        "content": "hello rust tool",
        "mode": "create"
    });

    let write_res = write_tool.execute(&write_args.to_string()).await.unwrap();
    assert!(write_res.contains("succeeded"));

    let read_args = serde_json::json!({
        "path": path_str
    });

    let read_res = read_tool.execute(&read_args.to_string()).await.unwrap();
    assert!(read_res.ends_with("hello rust tool"));
    let repeated_read_res = read_tool.execute(&read_args.to_string()).await.unwrap();
    assert_eq!(repeated_read_res, read_res);
    let hash = hash_from_read(&read_res).to_string();

    let overwrite_res = write_tool
        .execute(
            &serde_json::json!({
                "path": path_str,
                "content": "updated",
                "mode": "overwrite",
                "expected_sha256": hash,
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(overwrite_res.contains("operation=overwrite"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "updated");
}

#[tokio::test]
async fn read_text_pages_are_unicode_bounded_and_reconstruct_the_original() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("novel.txt");
    let original = "中文🦀e\u{301}\n".repeat(45);
    std::fs::write(&path, &original).unwrap();
    let read = ReadFileTool::new(permissive_security());
    let mut offset = 0;
    let mut expected_hash = None;
    let mut reconstructed = String::new();
    loop {
        let output = read
            .execute(
                &serde_json::json!({
                    "path": path, "offset": offset, "limit": 17,
                    "expected_sha256": expected_hash,
                })
                .to_string(),
            )
            .await
            .unwrap();
        let hash = hash_from_read(&output).to_owned();
        assert_eq!(expected_hash.as_ref().unwrap_or(&hash), &hash);
        expected_hash = Some(hash);
        let (_, rest) = output.split_once('\n').unwrap();
        let (metadata, page) = rest.split_once('\n').unwrap();
        assert!(page.chars().count() <= 17);
        assert!(metadata.contains(&format!("offset={offset},")));
        reconstructed.push_str(page);
        if metadata.contains("next_offset=null") {
            assert!(metadata.contains("complete=true"));
            break;
        }
        let next = metadata
            .split("next_offset=")
            .nth(1)
            .unwrap()
            .split(',')
            .next()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        assert!(next > offset);
        offset = next;
    }
    assert_eq!(reconstructed, original);
}

#[tokio::test]
async fn read_budget_fits_both_headers_and_resumes_with_different_capacity() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("中文.txt");
    let original = "ab🦀文".repeat(10_000);
    std::fs::write(&path, &original).unwrap();
    let read = ReadFileTool::new(permissive_security());
    let page = |budget, request: serde_json::Value| {
        let read = &read;
        crate::tool::CURRENT_RESULT_CHARS.scope(Some(budget), async move {
            let request = request.to_string();
            read.execute(&request).await
        })
    };
    let first = page(20_000, serde_json::json!({"path":path, "limit":30000}))
        .await
        .unwrap();
    let hash = hash_from_read(&first);
    let start = first.splitn(3, '\n').nth(2).unwrap();
    let offset = start.chars().count();
    assert!(offset > 12_000 && first.chars().count() <= 20_000);
    assert!(first.contains(&format!("next_offset={offset}, complete=false")));
    let second = page(
        32_000,
        serde_json::json!({"path":path, "offset":offset,"expected_sha256":hash}),
    )
    .await
    .unwrap();
    assert!(second.contains("complete=true"));
    assert_eq!(
        format!("{start}{}", second.splitn(3, '\n').nth(2).unwrap()),
        original
    );
    let small = page(
        50_000,
        serde_json::json!({"path":path, "select":{"limit":17}}),
    )
    .await
    .unwrap();
    assert!(small.contains("shown_chars=17,"));
    for invalid in [
        serde_json::json!({"path":path, "result_chars":30000}),
        serde_json::json!({"path":path, "select":{"result_chars":30000}}),
        serde_json::json!({"path":path, "select":{"limit":0}}),
    ] {
        assert!(page(1024, invalid).await.is_err());
    }
    let error = page(0, serde_json::json!({"path":path})).await.unwrap_err();
    assert!(error.to_string().contains("READ_OUTPUT_LIMIT"));
    std::fs::write(&path, "changed").unwrap();
    let conflict = page(
        50_000,
        serde_json::json!({"path":path,"offset":offset,"expected_sha256":hash}),
    )
    .await
    .unwrap_err();
    assert!(conflict.to_string().contains("version conflict"));
}

#[tokio::test]
async fn every_text_selector_is_bounded_including_a_single_giant_line() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("giant.txt");
    let original = format!("HEAD{}TAIL", "正文".repeat(30_000));
    std::fs::write(&path, original).unwrap();
    let read = ReadFileTool::new(permissive_security());
    for selectors in [
        serde_json::json!({}),
        serde_json::json!({"start_line": 1, "end_line": 1}),
        serde_json::json!({"query": "HEAD", "context_lines": 20}),
    ] {
        let mut args = selectors.as_object().unwrap().clone();
        args.insert("path".into(), serde_json::json!(path));
        let query_selected = args.contains_key("query");
        let output = read
            .execute(&serde_json::Value::Object(args).to_string())
            .await
            .unwrap();
        assert!(output.contains("HEAD"));
        assert!(!output.contains("TAIL"));
        let page = output.splitn(3, '\n').nth(2).unwrap();
        if query_selected {
            assert!(page.chars().count() <= READ_TEXT_DEFAULT_CHARS);
            assert!(page.contains("excerpt=true"));
            assert!(page.contains("total_chars=60008"));
        } else {
            assert_eq!(page.chars().count(), READ_TEXT_DEFAULT_CHARS);
            assert!(output.contains(&format!(
                "next_offset={READ_TEXT_DEFAULT_CHARS}, complete=false"
            )));
        }
    }
}

#[tokio::test]
async fn long_line_query_shows_late_unicode_match_and_preserves_complete_line_paging() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("unbroken-novel.txt");
    let original = format!("{}late-İ-NEEDLE尾部", "正文🦀İ".repeat(20_000));
    std::fs::write(&path, &original).unwrap();
    let read = ReadFileTool::new(permissive_security());
    let output = read
        .execute(
            &serde_json::json!({
                "path": path, "query": "late-i\u{307}-needle", "context_lines": 0,
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(output.contains("late-İ-NEEDLE尾部"));
    assert!(output.contains("excerpt=true"));
    assert!(!output.contains(&"正文🦀İ".repeat(3000)));
    assert!(output.splitn(3, '\n').nth(2).unwrap().chars().count() <= READ_TEXT_DEFAULT_CHARS);
    let hash = hash_from_read(&output);
    let complete_line = read
        .execute(
            &serde_json::json!({
                "path": path, "start_line": 1, "end_line": 1, "offset": 79_950,
                "expected_sha256": hash,
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(complete_line.contains("late-İ-NEEDLE尾部"));
    assert!(!complete_line.contains("excerpt=true"));
    assert_eq!(hash_from_read(&complete_line), hash);
}

#[tokio::test]
async fn read_continuation_rejects_changed_file_and_invalid_paging_bounds() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("mutable.txt");
    std::fs::write(&path, "original text").unwrap();
    let read = ReadFileTool::new(permissive_security());
    let first = read
        .execute(&serde_json::json!({"path": path}).to_string())
        .await
        .unwrap();
    let hash = hash_from_read(&first);
    std::fs::write(&path, "changed text").unwrap();
    let error = read
        .execute(
            &serde_json::json!({
                "path": path, "offset": 5, "expected_sha256": hash,
            })
            .to_string(),
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("read version conflict"));
    for bounds in [
        serde_json::json!({"limit": 0}),
        serde_json::json!({"limit": crate::tool::resource_read::FILE_TEXT_MAX_CHARS + 1}),
        serde_json::json!({"offset": 100}),
    ] {
        let mut args = bounds.as_object().unwrap().clone();
        args.insert("path".into(), serde_json::json!(path));
        assert!(read
            .execute(&serde_json::Value::Object(args).to_string())
            .await
            .is_err());
    }
    std::fs::write(&path, "").unwrap();
    let empty = read
        .execute(&serde_json::json!({"path": path}).to_string())
        .await
        .unwrap();
    assert!(empty.contains("shown_chars=0, total_chars=0, next_offset=null, complete=true"));
}

#[tokio::test]
async fn read_image_returns_typed_attachment_and_round_trips_edge_transport() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("pixel.png");
    let png = base64::engine::general_purpose::STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        .unwrap();
    std::fs::write(&path, &png).unwrap();
    let read = ReadFileTool::new(permissive_security());
    let arguments = serde_json::json!({ "path": path }).to_string();

    let result = read.execute_result(&arguments).await.unwrap();
    assert_eq!(result.model_attachments.len(), 1);
    assert_eq!(result.model_attachments[0].name, "pixel.png");
    assert_eq!(result.model_attachments[0].media_type, "image/png");
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(&result.model_attachments[0].data_base64)
            .unwrap(),
        png
    );
    let metadata: serde_json::Value = serde_json::from_str(&result.text).unwrap();
    assert_eq!(metadata["kind"], "resource_read");
    assert_eq!(metadata["view"], "image");
    assert_eq!(metadata["content"]["size_bytes"], png.len());
    assert_eq!(metadata["content"]["sha256"], sha256_hex(&png));

    let transport = read.execute(&arguments).await.unwrap();
    let decoded = ToolExecutionResult::decode_transport(transport);
    assert_eq!(decoded.model_attachments, result.model_attachments);
    let round_trip: serde_json::Value = serde_json::from_str(&decoded.text).unwrap();
    assert_eq!(round_trip["content"], metadata["content"]);
    assert_eq!(round_trip["ref"], metadata["ref"]);
    for view in ["auto", "image"] {
        let explicit = read
            .execute_result(&serde_json::json!({"path": path, "view": view}).to_string())
            .await
            .unwrap();
        assert_eq!(explicit.model_attachments, result.model_attachments);
        let value: serde_json::Value = serde_json::from_str(&explicit.text).unwrap();
        assert_eq!(value["content"], metadata["content"]);
        assert_eq!(value["ref"], metadata["ref"]);
    }
}

#[tokio::test]
async fn read_image_rejects_text_selectors_and_unknown_binary() {
    let tmp = TempDir::new().unwrap();
    let image = tmp.path().join("pixel.png");
    std::fs::write(&image, b"\x89PNG\r\n\x1a\nrest").unwrap();
    let binary = tmp.path().join("payload.bin");
    std::fs::write(&binary, b"\0\xff\0\xfe").unwrap();
    let read = ReadFileTool::new(permissive_security());

    let selector_error = read
        .execute_result(&serde_json::json!({ "path": image, "start_line": 1 }).to_string())
        .await
        .unwrap_err();
    assert!(selector_error
        .to_string()
        .contains("Image reads cannot use"));

    let binary_error = read
        .execute_result(&serde_json::json!({ "path": binary }).to_string())
        .await
        .unwrap_err();
    assert!(binary_error
        .to_string()
        .contains("is neither UTF-8 text nor a supported"));
}

#[tokio::test]
async fn read_image_uses_the_runtime_supplied_artifact_limit() {
    let tmp = TempDir::new().unwrap();
    let image = tmp.path().join("pixel.png");
    image::RgbImage::new(1, 1).save(&image).unwrap();
    let read =
        ReadFileTool::new_with_permissions_and_limit(broker_from_config(permissive_security()), 8);
    let error = read
        .execute_result(&serde_json::json!({ "path": image }).to_string())
        .await
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("per-file model-input limit of 8 bytes"));
}

#[tokio::test]
async fn direct_file_tool_uses_same_broker_for_outside_approval() {
    let workspace = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let outside_file = outside.path().join("shared.txt");
    std::fs::write(&outside_file, "shared evidence").unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(StaticApprovalProvider {
        decision: ApprovalDecision::AllowOnce {
            rationale: "用户任务需要这个文件".to_string(),
            risk_tags: Vec::new(),
        },
        calls: Arc::clone(&calls),
    });
    let profile = PermissionProfile::from_config(&jailed_security(workspace.path())).unwrap();
    let broker = Arc::new(PermissionBroker::new(Arc::new(profile), provider));
    let read = ReadFileTool::new_with_permissions(broker)
        .execute(&serde_json::json!({ "path": outside_file.to_string_lossy() }).to_string())
        .await
        .unwrap();

    assert!(read.contains("shared evidence"));
    assert_eq!(calls.load(AtomicOrdering::SeqCst), 1);
}

#[tokio::test]
async fn test_write_rejects_create_overwrite_and_stale_hash() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("existing.txt");
    std::fs::write(&path, "original").unwrap();
    let write_tool = WriteFileTool::new(jailed_security(tmp.path()));

    let create_error = write_tool
        .execute(
            &serde_json::json!({
                "path": "existing.txt",
                "content": "clobber",
                "mode": "create"
            })
            .to_string(),
        )
        .await
        .unwrap_err();
    assert!(create_error.to_string().contains("refuses to overwrite"));

    let stale_error = write_tool
        .execute(
            &serde_json::json!({
                "path": "existing.txt",
                "content": "clobber",
                "mode": "overwrite",
                "expected_sha256": "stale"
            })
            .to_string(),
        )
        .await
        .unwrap_err();
    assert!(stale_error.to_string().contains("File version conflict"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "original");
}

#[tokio::test]
async fn test_edit_is_versioned_atomic_and_emits_file_change() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("src.rs");
    std::fs::write(&path, "fn answer() -> i32 {\n    41\n}\n").unwrap();
    let security = jailed_security(tmp.path());
    let read_tool = ReadFileTool::new(Arc::clone(&security));
    let read_output = read_tool
        .execute(&serde_json::json!({ "path": "src.rs" }).to_string())
        .await
        .unwrap();
    let expected_sha256 = hash_from_read(&read_output).to_string();

    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    bus.subscribe(
        "chat/file_change".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let edit_tool = EditFileTool::new_with_bus(security, Arc::clone(&bus));
    let result = CURRENT_SESSION_ID
        .scope("coding-session".to_string(), async {
            edit_tool
                .execute(
                    &serde_json::json!({
                        "path": "src.rs",
                        "expected_sha256": expected_sha256,
                        "edits": [{
                            "old_text": "    41",
                            "new_text": "    42"
                        }]
                    })
                    .to_string(),
                )
                .await
        })
        .await
        .unwrap();
    assert!(result.contains("-    41"));
    assert!(result.contains("+    42"));
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "fn answer() -> i32 {\n    42\n}\n"
    );
    let event = tokio::time::timeout(tokio::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.event_type, TYPE_FILE_CHANGE);
    assert_eq!(
        event
            .payload
            .get("session_id")
            .and_then(|value| value.as_str()),
        Some("coding-session")
    );
    assert_eq!(
        event
            .payload
            .get("operation")
            .and_then(|value| value.as_str()),
        Some("edit")
    );
}

#[tokio::test]
async fn test_edit_rejects_stale_hash_and_ambiguous_match_without_writing() {
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("duplicate.txt");
    std::fs::write(&path, "same\nsame\n").unwrap();
    let edit_tool = EditFileTool::new(jailed_security(tmp.path()));

    let stale = edit_tool
        .execute(
            &serde_json::json!({
                "path": "duplicate.txt",
                "expected_sha256": "stale",
                "edits": [{ "old_text": "same", "new_text": "new" }]
            })
            .to_string(),
        )
        .await
        .unwrap_err();
    assert!(stale.to_string().contains("version conflict"));

    let hash = sha256_hex(b"same\nsame\n");
    let ambiguous = edit_tool
        .execute(
            &serde_json::json!({
                "path": "duplicate.txt",
                "expected_sha256": hash,
                "edits": [{ "old_text": "same", "new_text": "new" }]
            })
            .to_string(),
        )
        .await
        .unwrap_err();
    assert!(ambiguous.to_string().contains("matches 2 times"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "same\nsame\n");
}

#[tokio::test]
async fn test_read_file_query_and_line_range_return_numbered_evidence() {
    let tmp_file = NamedTempFile::new().unwrap();
    std::fs::write(
        tmp_file.path(),
        "alpha\ncontext before\nRetire requires reason\ncontext after\nomega\n",
    )
    .unwrap();
    let read_tool = ReadFileTool::new(permissive_security());

    let query_result = read_tool
        .execute(
            &serde_json::json!({
                "path": tmp_file.path(),
                "query": "retire requires",
                "context_lines": 1
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(query_result.contains("matches=1"));
    assert!(query_result.contains("     2 | context before"));
    assert!(query_result.contains("     3 | Retire requires reason"));
    assert!(query_result.contains("     4 | context after"));
    assert!(!query_result.contains("alpha"));

    let range_result = read_tool
        .execute(
            &serde_json::json!({
                "path": tmp_file.path(),
                "start_line": 3,
                "end_line": 4
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(range_result.contains("lines=3..4"));
    assert!(range_result.contains("     3 | Retire requires reason"));
    assert!(!range_result.contains("context before"));
}

#[tokio::test]
async fn test_directory_read_and_search_are_scoped_and_structured() {
    let tmp = TempDir::new().unwrap();
    std::fs::create_dir_all(tmp.path().join("src")).unwrap();
    std::fs::create_dir_all(tmp.path().join("target")).unwrap();
    std::fs::create_dir_all(tmp.path().join(".hidden")).unwrap();
    std::fs::write(
        tmp.path().join("src/lib.rs"),
        "pub fn alpha() {}\npub fn answer() -> i32 { 42 }\n",
    )
    .unwrap();
    std::fs::write(tmp.path().join("src/readme.txt"), "answer text\n").unwrap();
    std::fs::write(tmp.path().join("target/generated.rs"), "answer\n").unwrap();
    std::fs::write(tmp.path().join(".hidden/secret.rs"), "answer\n").unwrap();
    let security = jailed_security(tmp.path());

    let list_tool = ReadFileTool::new(Arc::clone(&security));
    let listed: serde_json::Value = serde_json::from_str(
        &list_tool
            .execute(
                &serde_json::json!({
                    "path": ".",
                    "select":{"recursive":true,"glob": "**/*.rs"}
                })
                .to_string(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let listed = &listed["content"];
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert!(listed["visited"]
        .as_u64()
        .is_some_and(|visited| visited > 0));
    assert_eq!(listed["truncated"], false);
    assert!(entries.iter().any(|entry| entry["path"] == "src/lib.rs"));
    assert!(entries
        .iter()
        .any(|entry| entry["path"] == "target/generated.rs"));

    let search_tool = SearchTool::new(security);
    let searched: serde_json::Value = serde_json::from_str(
        &search_tool
            .execute(
                &serde_json::json!({
                    "query": "answer",
                    "paths": ["src"],
                    "glob": "**/*.rs",
                    "context_lines": 1
                })
                .to_string(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(searched["count"], 1);
    assert!(searched["visited"]
        .as_u64()
        .is_some_and(|visited| visited > 0));
    assert!(searched["scanned_bytes"]
        .as_u64()
        .is_some_and(|bytes| bytes > 0));
    assert_eq!(searched["truncated"], false);
    assert_eq!(searched["matches"][0]["path"], "src/lib.rs");
    assert_eq!(searched["matches"][0]["line"], 2);
    assert_eq!(searched["matches"][0]["context"][0]["line"], 1);
}

#[tokio::test]
async fn test_coding_tools_end_to_end_bugfix() {
    #[cfg(target_os = "macos")]
    let _sandbox_guard = MACOS_SANDBOX_EXEC_TEST_LOCK.lock().await;
    let tmp = TempDir::new().unwrap();
    std::fs::create_dir_all(tmp.path().join("src")).unwrap();
    std::fs::write(
        tmp.path().join("src/lib.rs"),
        "pub fn parse_retry_after(value: &str) -> Option<u64> {\n    value.parse().ok()\n}\n",
    )
    .unwrap();
    std::fs::write(
        tmp.path().join("check.rs"),
        "#[path = \"src/lib.rs\"]\nmod lib;\n\n#[test]\nfn accepts_whitespace() {\n    assert_eq!(lib::parse_retry_after(\" 120 \\t\"), Some(120));\n}\n",
    )
    .unwrap();
    let security = jailed_security(tmp.path());

    let list = ReadFileTool::new(Arc::clone(&security))
        .execute(
            &serde_json::json!({ "path": ".", "select":{"recursive":true,"glob": "**/*.rs"} })
                .to_string(),
        )
        .await
        .unwrap();
    assert!(list.contains("src/lib.rs"));

    let search = SearchTool::new(Arc::clone(&security))
        .execute(
            &serde_json::json!({
                "query": "parse_retry_after",
                "paths": ["src"],
                "glob": "**/*.rs"
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(search.contains("src/lib.rs"));

    let read_tool = ReadFileTool::new(Arc::clone(&security));
    let read = read_tool
        .execute(&serde_json::json!({ "path": "src/lib.rs" }).to_string())
        .await
        .unwrap();
    let expected_sha256 = hash_from_read(&read).to_string();
    EditFileTool::new(Arc::clone(&security))
        .execute(
            &serde_json::json!({
                "path": "src/lib.rs",
                "expected_sha256": expected_sha256,
                "edits": [{
                    "old_text": "value.parse().ok()",
                    "new_text": "value.trim().parse().ok()"
                }]
            })
            .to_string(),
        )
        .await
        .unwrap();

    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let background = Arc::new(BackgroundTaskConfig {
        artifact_dir: tmp.path().join("artifacts").to_string_lossy().to_string(),
        ..BackgroundTaskConfig::default()
    });
    let command = platform_test_shell_command(
        "rustc --edition=2021 --test check.rs -o check-bin && ./check-bin",
        "rustc --edition=2021 --test check.rs -o check-bin.exe; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; & .\\check-bin.exe; exit $LASTEXITCODE",
    );
    let result = ExecuteCommandTool::new_with_configs(bus, background, security, 30)
        .execute(
            &serde_json::json!({
                "cwd": ".",
                "command": command,
                "wait_ms": 30000
            })
            .to_string(),
        )
        .await
        .unwrap();
    let result_json: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(
        result_json["exit_code"], 0,
        "cross-platform coding smoke failed: {result_json}"
    );
    assert_eq!(result_json["process_status"], "succeeded");
    assert!(result.contains("1 passed"));
}

#[cfg(unix)]
#[tokio::test]
async fn full_access_exec_does_not_require_a_writable_workspace_root() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("project");
    std::fs::create_dir_all(root.join("output")).unwrap();
    // A regular file makes mkdir fail even for a root test runner.
    std::fs::write(root.join(".morphz"), b"untouched").unwrap();
    let config = Arc::new(PermissionConfig {
        mode: PermissionMode::FullAccess,
        workspace_root: root.to_string_lossy().into_owned(),
        ..PermissionConfig::default()
    });
    let tool = ExecuteCommandTool::new_with_configs(
        Arc::new(crate::event::InMemoryEventBus::new()),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: dir.path().join("artifacts").to_string_lossy().into_owned(),
            ..BackgroundTaskConfig::default()
        }),
        config,
        30,
    );
    let permissions = std::fs::metadata(&root).unwrap().permissions();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o555)).unwrap();
    let result = tool.execute(&serde_json::json!({
        "command": r#"f=$(mktemp "$TMPDIR/morphz-test.XXXXXXXX") && printf ok > "$f" && mv "$f" output/receipt && printf '%s' "$TMPDIR""#
    }).to_string()).await;
    std::fs::set_permissions(&root, permissions).unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&result.unwrap()).unwrap();
    assert_eq!(receipt["exit_code"], 0, "{receipt}");
    assert_eq!(
        receipt["output"],
        std::env::temp_dir().to_string_lossy().as_ref()
    );
    assert_eq!(std::fs::read(root.join("output/receipt")).unwrap(), b"ok");
    assert_eq!(std::fs::read(root.join(".morphz")).unwrap(), b"untouched");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn failed_exec_explains_conditional_permission_request() {
    let _sandbox_guard = MACOS_SANDBOX_EXEC_TEST_LOCK.lock().await;
    let workspace = TempDir::new().unwrap();
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let background = Arc::new(BackgroundTaskConfig {
        artifact_dir: workspace
            .path()
            .join("artifacts")
            .to_string_lossy()
            .into_owned(),
        ..BackgroundTaskConfig::default()
    });
    let output = ExecuteCommandTool::new_with_configs(
        bus,
        background,
        jailed_security(workspace.path()),
        30,
    )
    .execute(&serde_json::json!({ "command": "printf '%s' \"$TMPDIR\"; exit 7" }).to_string())
    .await
    .unwrap();
    let output: serde_json::Value = serde_json::from_str(&output).unwrap();

    assert_eq!(
        output["exit_code"], 7,
        "unexpected sandbox result: {output}"
    );
    assert_eq!(
        std::fs::canonicalize(output["output"].as_str().unwrap()).unwrap(),
        workspace.path().join(".morphz/tmp").canonicalize().unwrap()
    );
    assert_eq!(
        output["effective_boundary"]["permission_request_available"],
        true
    );
    let guidance = output["boundary_remediation"].as_str().unwrap();
    assert!(guidance.contains("sandbox_permissions=require_escalated"));
    assert!(guidance.contains("only when stderr or other evidence clearly shows"));
    assert!(guidance.contains("protected_paths"));
}

#[tokio::test]
async fn test_tool_path_permission_fallback() {
    let read_tool = ReadFileTool::new(permissive_security());
    // Read an obviously missing directory and verify a graceful error string instead of panic.
    let bad_args = serde_json::json!({
        "path": "/obviously_not_exist_dir/no_file.txt"
    });
    let res = read_tool.execute(&bad_args.to_string()).await.unwrap();
    assert!(res.contains("does not exist") || res.contains("System error"));
}

#[tokio::test]
async fn default_profile_reads_outside_workspace_without_granting_write_access() {
    let workspace = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let outside_file = outside.path().join("host-fact.txt");
    std::fs::write(&outside_file, "read-only host fact").unwrap();
    let config = PermissionConfig {
        workspace_root: workspace.path().to_string_lossy().into_owned(),
        ..PermissionConfig::default()
    };
    let read_tool = ReadFileTool::new(Arc::new(config));
    let result = read_tool
        .execute(
            &serde_json::json!({
                "path": outside_file
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(result.contains("read-only host fact"));
}

#[tokio::test]
async fn test_exec_tool() {
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let tool = exec_tool_for_tests(Arc::clone(&bus));

    let args = serde_json::json!({
        "command": "echo 'hello exec'"
    });

    let res = tool.execute(&args.to_string()).await.unwrap();
    assert!(res.contains("hello exec"));
}

#[test]
fn injected_secret_isolation_never_guesses_from_arbitrary_text() {
    let input = "wait_task-1783981186436392000-5698 Bearer abc.def-123 agtk_1234567890";
    assert_eq!(isolate_injected_secret_output(input, &[]), input);
    assert_eq!(
        isolate_injected_secret_output(input, &["abc.def-123".to_string()]),
        "wait_task-1783981186436392000-5698 Bearer [INJECTED_SECRET_BLOCKED] agtk_1234567890"
    );
}

#[test]
fn managed_ssh_credential_aliases_are_audited_but_not_injected_as_process_environment() {
    let approved = vec![
        "SSH_AUTH_SOCK".to_string(),
        "SCNET_SSH_KEY".to_string(),
        "SCNET_SSH_KEY_PASSPHRASE".to_string(),
        "FEATURIZE_SSH_PASSWORD".to_string(),
    ];

    assert_eq!(
        executable_secret_aliases(true, &approved),
        vec!["SSH_AUTH_SOCK"]
    );
    assert_eq!(executable_secret_aliases(false, &approved), approved);
}

#[tokio::test]
async fn exec_preserves_arbitrary_text_and_isolates_only_named_environment_secrets() {
    let literal_command = platform_test_shell_command(
        "printf agtk_1234567890",
        "[Console]::Out.Write('agtk_1234567890')",
    );
    let literal_result = exec_tool_for_tests(Arc::new(crate::event::InMemoryEventBus::new()))
        .execute(
            &serde_json::json!({
                "command": literal_command
            })
            .to_string(),
        )
        .await
        .unwrap();
    let literal_value: serde_json::Value = serde_json::from_str(&literal_result).unwrap();
    assert_eq!(literal_value["output"], "agtk_1234567890");

    let _environment_guard = SECRET_ENV_TEST_LOCK.lock().await;
    const NAME: &str = "MORPHZ_TEST_OPAQUE";
    unsafe { std::env::set_var(NAME, "test-secret-value-123") };
    let secret_command = platform_test_shell_command(
        "printf \"$MORPHZ_TEST_OPAQUE\"",
        "[Console]::Out.Write($env:MORPHZ_TEST_OPAQUE)",
    );
    let result = exec_tool_for_tests(Arc::new(crate::event::InMemoryEventBus::new()))
        .execute(
            &serde_json::json!({
                "command": secret_command,
                "requested_permissions": { "secret_env": [NAME] }
            })
            .to_string(),
        )
        .await;
    unsafe { std::env::remove_var(NAME) };
    let value: serde_json::Value = serde_json::from_str(&result.unwrap()).unwrap();
    assert_eq!(value["exit_code"], 0);
    assert_eq!(value["effective_boundary"]["secret_env"][0], NAME);
    assert!(!value.to_string().contains("test-secret-value-123"));
    assert_eq!(value["output"], "[INJECTED_SECRET_BLOCKED]");
}

#[test]
fn exec_shell_parser_normalizes_only_one_complete_top_level_async_list() {
    for command in [
        "sleep 10 &",
        "python job.py > job.log 2>&1 & # managed",
        "producer | consumer &",
        "prepare && serve &",
        "  printf 你好 &  ",
        "cat <<'EOF' &\nR&D\nEOF",
    ] {
        let prepared = prepare_managed_shell_command(command, false).unwrap();
        assert!(prepared.background, "{command}");
        assert_eq!(prepared.background_source, Some("normalized_shell_async"));
        assert_eq!(prepared.command.len() + 1, command.len());
    }

    for command in [
        "sleep 10 & echo sibling",
        "sleep 10 &\necho sibling",
        "(sleep 10 &)",
        "echo \"$(sleep 10 &)\"",
        "echo `sleep 10 &`",
        "sleep 10 & wait",
        "a & b &",
        "printf child &>/dev/null",
    ] {
        assert!(
            prepare_managed_shell_command(command, false).is_err(),
            "unsafe job-control program was accepted: {command}"
        );
    }
}

#[test]
fn exec_shell_parser_distinguishes_heredoc_and_expansion_ampersands() {
    for command in [
        "cargo test && echo done",
        "printf 'R&D' 2>&1",
        "printf R\\&D",
        "value=${x%&}; bits=$((1 & 3)); printf '%s' \"$value$bits\"",
        "python3 <<'PY'\nflags = 3\nassert flags&2\nall_ok &= True\nPY",
        "cat <<'HTML'\n&lt;body&gt;R&amp;D&lt;/body&gt;\nHTML",
        "cat <<-EOF\n\tR&D\n\tEOF",
        "cat <<'EOF'\n$(sleep 10 &)\nEOF",
    ] {
        let prepared = prepare_managed_shell_command(command, false).unwrap();
        assert!(!prepared.background, "{command}");
        assert_eq!(prepared.command, command);
    }

    assert!(prepare_managed_shell_command("cat <<EOF\n$(sleep 10 &)\nEOF", false).is_err());
    assert!(managed_exec_background_request(
        r#"{"command":"sleep 1","background":true,"wait_ms":10}"#
    )
    .is_err());
}

#[tokio::test]
async fn exec_rejects_non_equivalent_shell_job_control_programs() {
    let workspace = TempDir::new().unwrap();
    let tool = ExecuteCommandTool::new_with_configs(
        Arc::new(crate::event::InMemoryEventBus::new()),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: workspace
                .path()
                .join("artifacts")
                .to_string_lossy()
                .into_owned(),
            ..BackgroundTaskConfig::default()
        }),
        permissive_security(),
        30,
    );

    let error = tool
        .execute(&serde_json::json!({ "command": "sleep 100 & echo unsafe-sibling" }).to_string())
        .await
        .unwrap_err();

    assert!(error.to_string().contains("cannot safely normalize"));
}

#[tokio::test]
async fn exec_output_monitor_drain_is_bounded_and_cancels_stuck_readers() {
    let mut stdout_task = tokio::spawn(std::future::pending::<()>());
    let mut stderr_task = tokio::spawn(std::future::pending::<()>());

    let drained = drain_exec_output_monitors(
        &mut stdout_task,
        &mut stderr_task,
        tokio::time::Duration::from_millis(10),
    )
    .await;

    assert!(!drained);
    assert!(stdout_task.is_finished());
    assert!(stderr_task.is_finished());
}

#[cfg(windows)]
#[test]
fn windows_termination_accepts_an_already_exited_process() {
    let mut child = std::process::Command::new("cmd.exe")
        .args(["/D", "/C", "exit 0"])
        .spawn()
        .unwrap();
    let pid = child.id() as i32;
    assert!(child.wait().unwrap().success());
    // Keep Child alive so Windows still has a handle to the exited process.
    assert_eq!(terminate_process_tree(pid), Ok(false));
}

#[cfg(windows)]
#[test]
fn windows_termination_stops_a_running_process() {
    let mut child = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Sleep -Seconds 60",
        ])
        .spawn()
        .unwrap();
    assert_eq!(terminate_process_tree(child.id() as i32), Ok(true));
    assert!(!child.wait().unwrap().success());
}

#[tokio::test]
async fn exec_output_monitor_drain_does_not_repoll_a_completed_reader_after_timeout() {
    let mut stdout_task = tokio::spawn(async {});
    let mut stderr_task = tokio::spawn(std::future::pending::<()>());
    while !stdout_task.is_finished() {
        tokio::task::yield_now().await;
    }

    let drained = drain_exec_output_monitors(
        &mut stdout_task,
        &mut stderr_task,
        tokio::time::Duration::from_millis(10),
    )
    .await;

    assert!(!drained);
    assert!(stdout_task.is_finished());
    assert!(stderr_task.is_finished());
}

#[tokio::test]
async fn exec_output_monitor_keeps_reading_after_non_utf8_bytes() {
    let archive_file = NamedTempFile::new().unwrap();
    let archive_path = archive_file.path().to_string_lossy().to_string();
    let buffer = Arc::new(ExecutionBuffer {
        output: std::sync::Mutex::new(String::new()),
        archive: std::sync::Mutex::new(std::fs::File::create(&archive_path).unwrap()),
        event_pending: std::sync::Mutex::new(String::new()),
        archive_path,
        truncated: AtomicBool::new(false),
        event_flush_scheduled: AtomicBool::new(false),
        max_bytes: 1024,
        event_coalesce_ms: 10,
        max_event_chars: 128,
        injected_secret_values: Vec::new(),
        task_id: "non_utf8_output".to_string(),
        bus: Arc::new(crate::event::InMemoryEventBus::new()),
        session_id: "session_test".to_string(),
        context_id: "context_test".to_string(),
        initiating_principal_id: None,
        causal_route: None,
    });
    let (mut writer, reader) = tokio::io::duplex(64);
    let write_task = tokio::spawn(async move {
        writer.write_all(b"first\xffline\nsecond\n").await.unwrap();
        writer.shutdown().await.unwrap();
    });

    monitor_pipe(
        reader,
        Arc::clone(&buffer),
        Arc::new(AtomicBool::new(false)),
        EdgeOutputStream::Stdout,
        None,
    )
    .await;
    write_task.await.unwrap();

    let output = buffer.get_all();
    assert!(output.starts_with("first"));
    assert!(output.ends_with("line\nsecond\n"));
}

#[cfg(unix)]
#[tokio::test]
async fn exec_kills_residual_process_group_when_detachment_is_constructed_dynamically() {
    let workspace = TempDir::new().unwrap();
    let tool = ExecuteCommandTool::new_with_configs(
        Arc::new(crate::event::InMemoryEventBus::new()),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: workspace
                .path()
                .join("artifacts")
                .to_string_lossy()
                .into_owned(),
            ..BackgroundTaskConfig::default()
        }),
        permissive_security(),
        30,
    );

    let error = tool
        .execute(
            &serde_json::json!({
                "command": "/bin/sh -c 'sleep 100 &'",
                "wait_ms": 1_000
            })
            .to_string(),
        )
        .await
        .unwrap_err();

    assert!(error.to_string().contains("child processes still alive"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn exec_cwd_outside_profile_requires_explicit_escalation() {
    let _sandbox_guard = MACOS_SANDBOX_EXEC_TEST_LOCK.lock().await;
    let tmp = TempDir::new().unwrap();
    std::fs::create_dir_all(tmp.path().join("crate-a")).unwrap();
    let security = jailed_security(tmp.path());
    let background = Arc::new(BackgroundTaskConfig {
        artifact_dir: tmp.path().join("artifacts").to_string_lossy().to_string(),
        ..BackgroundTaskConfig::default()
    });
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let tool = ExecuteCommandTool::new_with_configs(bus, background, security, 30);

    let result = tool
        .execute(
            &serde_json::json!({
                "command": "pwd",
                "cwd": "crate-a"
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(
        result.contains("crate-a"),
        "unexpected exec result: {result}"
    );

    let rejected = tool
        .execute(
            &serde_json::json!({
                "command": "pwd",
                "cwd": "/tmp"
            })
            .to_string(),
        )
        .await
        .unwrap_err();
    assert!(rejected
        .to_string()
        .contains("sandbox_permissions=require_escalated"));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn exec_with_jailed_profile_uses_bubblewrap_or_fails_closed_when_missing() {
    let tmp = TempDir::new().unwrap();
    std::fs::create_dir_all(tmp.path().join("crate-a")).unwrap();
    let security = jailed_security(tmp.path());
    let background = Arc::new(BackgroundTaskConfig {
        artifact_dir: tmp.path().join("artifacts").to_string_lossy().to_string(),
        ..BackgroundTaskConfig::default()
    });
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let tool = ExecuteCommandTool::new_with_configs(bus, background, security, 30);

    let result = tool
        .execute(
            &serde_json::json!({
                "command": "pwd",
                "cwd": "crate-a"
            })
            .to_string(),
        )
        .await;
    let report = NativeSandbox::for_current_platform().report();
    match report.status {
        EnforcementStatus::Enforced => {
            let output = result.expect("Bubblewrap-backed exec should run");
            assert!(
                output.contains("crate-a"),
                "unexpected exec result: {output}"
            );
        }
        EnforcementStatus::Pending | EnforcementStatus::Unavailable => {
            let message = result.unwrap_err().to_string();
            assert!(
                message.contains("Bubblewrap"),
                "unexpected error: {message}"
            );
            assert!(
                message.contains("fail_closed=true"),
                "Linux jailed execution must not fall back to an unconfined Shell: {message}"
            );
        }
    }
}

#[test]
fn exec_permission_delta_omits_existing_scope_and_rejects_sensitive_roots() {
    let workspace = TempDir::new().unwrap();
    let inside = workspace.path().join("inside");
    std::fs::create_dir(&inside).unwrap();
    let security = jailed_security(workspace.path());
    let profile = PermissionProfile::from_config(&security).unwrap();
    let policy = SandboxPolicy::workspace(workspace.path());

    let already_allowed = requested_capability_delta(
        &RequestedExecPermissions {
            read_paths: vec![inside.to_string_lossy().into_owned()],
            ..RequestedExecPermissions::default()
        },
        &profile,
        &policy,
    )
    .unwrap();
    assert!(already_allowed.is_empty());

    let external = TempDir::new().unwrap();
    let external_file = external.path().join("known_hosts");
    std::fs::write(&external_file, "host ssh-ed25519 AAAA\n").unwrap();
    let file_delta = requested_capability_delta(
        &RequestedExecPermissions {
            read_paths: vec![external_file.to_string_lossy().into_owned()],
            ..RequestedExecPermissions::default()
        },
        &profile,
        &policy,
    )
    .unwrap();
    assert_eq!(
        file_delta.read_roots,
        vec![std::fs::canonicalize(external_file).unwrap()]
    );

    let sensitive = external.path().join(".ssh");
    std::fs::create_dir_all(&sensitive).unwrap();
    let error = requested_capability_delta(
        &RequestedExecPermissions {
            read_paths: vec![sensitive.to_string_lossy().into_owned()],
            ..RequestedExecPermissions::default()
        },
        &profile,
        &policy,
    )
    .unwrap_err();
    assert!(error.to_string().contains("protected_paths"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn exec_escalation_is_reviewed_and_granted_for_one_command_only() {
    let _sandbox_guard = MACOS_SANDBOX_EXEC_TEST_LOCK.lock().await;
    let workspace = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(StaticApprovalProvider {
        decision: ApprovalDecision::AllowOnce {
            rationale: "测试允许一次".to_string(),
            risk_tags: Vec::new(),
        },
        calls: Arc::clone(&calls),
    });
    let background = Arc::new(BackgroundTaskConfig {
        artifact_dir: workspace
            .path()
            .join("artifacts")
            .to_string_lossy()
            .into_owned(),
        ..BackgroundTaskConfig::default()
    });
    let tool = ExecuteCommandTool::new_with_runtime(
        Arc::new(crate::event::InMemoryEventBus::new()),
        background,
        jailed_security(workspace.path()),
        provider,
        30,
    );
    let approved_path = outside.path().join("approved.txt");
    let denied_path = outside.path().join("not-approved.txt");

    let approved = tool
        .execute(
            &serde_json::json!({
                "command": format!("printf approved > '{}'", approved_path.display()),
                "sandbox_permissions": "require_escalated",
                "requested_permissions": {
                    "write_paths": [outside.path()]
                },
                "justification": "验证一次性目录授权"
            })
            .to_string(),
        )
        .await
        .unwrap();
    let approved_json: serde_json::Value = serde_json::from_str(&approved).unwrap();
    assert_eq!(approved_json["exit_code"], 0, "{approved}");
    assert_eq!(std::fs::read_to_string(&approved_path).unwrap(), "approved");
    assert_eq!(calls.load(AtomicOrdering::SeqCst), 1);

    let denied = tool
        .execute(
            &serde_json::json!({
                "command": format!("printf denied > '{}'", denied_path.display())
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(!denied.contains("exit code 0"));
    assert!(!denied_path.exists());
    assert_eq!(calls.load(AtomicOrdering::SeqCst), 1);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn exec_approval_time_is_deducted_before_synchronous_child_wait() {
    let _sandbox_guard = MACOS_SANDBOX_EXEC_TEST_LOCK.lock().await;
    let workspace = TempDir::new().unwrap();
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let tool = ExecuteCommandTool::new_with_runtime(
        Arc::clone(&bus),
        Arc::new(BackgroundTaskConfig {
            timeout_notify_enabled: false,
            artifact_dir: workspace
                .path()
                .join("artifacts")
                .to_string_lossy()
                .into_owned(),
            ..BackgroundTaskConfig::default()
        }),
        jailed_security(workspace.path()),
        Arc::new(DelayedApprovalProvider {
            delay: tokio::time::Duration::from_millis(800),
        }),
        2,
    );

    // The orchestrator applies this same two-second timeout around the complete tool call.
    // Approval consumes 800ms. The child must therefore detach using the remaining budget,
    // rather than waiting another full 1.75s and being abandoned in `Starting`.
    let result = tokio::time::timeout(
        tokio::time::Duration::from_secs(2),
        tool.execute(
            &serde_json::json!({
                "command": "sleep 5",
                "wait_ms": 2_000,
                "sandbox_permissions": "require_escalated",
                "requested_permissions": { "network": true },
                "justification": "验证审批耗时计入 exec 同步预算"
            })
            .to_string(),
        ),
    )
    .await
    .expect("exec must detach before the whole-tool timeout")
    .unwrap();
    let result: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["execution"], "background", "{result}");
    assert_eq!(result["task_status"], "running", "{result}");

    let task_id = result["task_id"].as_str().unwrap();
    KillTaskTool::without_scheduler()
        .execute(&serde_json::json!({ "task_id": task_id }).to_string())
        .await
        .unwrap();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn exec_escalation_denial_prevents_process_start() {
    let workspace = TempDir::new().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(StaticApprovalProvider {
        decision: ApprovalDecision::Deny {
            rationale: "测试拒绝".to_string(),
            risk_tags: vec!["test".to_string()],
        },
        calls: Arc::clone(&calls),
    });
    let tool = ExecuteCommandTool::new_with_runtime(
        Arc::new(crate::event::InMemoryEventBus::new()),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: workspace
                .path()
                .join("artifacts")
                .to_string_lossy()
                .into_owned(),
            ..BackgroundTaskConfig::default()
        }),
        jailed_security(workspace.path()),
        provider,
        30,
    );

    let error = tool
        .execute(
            &serde_json::json!({
                "command": "printf should-not-run > denied.txt",
                "sandbox_permissions": "require_escalated",
                "requested_permissions": { "network": true },
                "justification": "验证拒绝路径"
            })
            .to_string(),
        )
        .await
        .unwrap_err();

    assert!(error.to_string().contains("permission review rejected"));
    assert!(!workspace.path().join("denied.txt").exists());
    assert_eq!(calls.load(AtomicOrdering::SeqCst), 1);
}

#[tokio::test]
async fn test_exec_archives_full_output_when_context_preview_is_truncated() {
    let tmp = TempDir::new().unwrap();
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let background = Arc::new(BackgroundTaskConfig {
        max_output_buffer_bytes: 5,
        artifact_dir: tmp.path().to_string_lossy().to_string(),
        ..BackgroundTaskConfig::default()
    });
    let tool = ExecuteCommandTool::new_with_configs(bus, background, permissive_security(), 30);
    let command =
        platform_test_shell_command("printf abcdefghi", "[Console]::Out.Write('abcdefghi')");
    let result = tool
        .execute(&serde_json::json!({ "command": command }).to_string())
        .await
        .unwrap();
    assert!(result.contains("Context preview was truncated at the buffer limit"));

    let archive_path = std::fs::read_dir(tmp.path())
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(std::fs::read_to_string(archive_path).unwrap(), "abcdefghi");
}

#[tokio::test]
async fn test_command_detach_to_background() {
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let tool = exec_tool_for_tests(Arc::clone(&bus));

    let command = platform_test_shell_command(
        "sleep 10 && echo 'finished'",
        "Start-Sleep -Seconds 10; [Console]::Out.WriteLine('finished')",
    );
    // Start a long-running command with a short synchronous wait interval.
    let args = serde_json::json!({
        "command": command,
        "wait_ms": 1000
    });

    let res = tool.execute(&args.to_string()).await.unwrap();
    let result: serde_json::Value = serde_json::from_str(&res).unwrap();
    assert_eq!(result["execution"], "background");
    assert_eq!(result["task_status"], "running");
    let task_id = result["task_id"].as_str().unwrap();
    assert!(task_id.starts_with("task_"));
    KillTaskTool::without_scheduler()
        .execute(&serde_json::json!({ "task_id": task_id }).to_string())
        .await
        .unwrap();
}

#[tokio::test]
async fn explicit_background_reserves_child_before_spawn_and_returns_started_receipt() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let scheduler = start_test_durable_background_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let workspace = TempDir::new().unwrap();
    let release = workspace.path().join("release");
    let completed = workspace.path().join("completed");
    let tool = ExecuteCommandTool::new_with_permissions_and_scheduler(
        bus,
        Arc::new(BackgroundTaskConfig {
            artifact_dir: workspace
                .path()
                .join("artifacts")
                .to_string_lossy()
                .into_owned(),
            timeout_notify_enabled: false,
            ..BackgroundTaskConfig::default()
        }),
        broker_from_config(permissive_security()),
        30,
        Some(scheduler),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id("activation-explicit-background", "exec-call").unwrap(),
        activation_id: "activation-explicit-background".to_string(),
        thread_id: "thread-explicit-background".to_string(),
        agent_id: "agent-explicit-background".to_string(),
        context_id: "context-explicit-background".to_string(),
        session_id: "session-explicit-background".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-explicit-background",
        "trigger-explicit-background",
    )
    .await;
    let release_literal = powershell_test_literal(release.display().to_string());
    let completed_literal = powershell_test_literal(completed.display().to_string());
    let command = platform_test_shell_command(
        format!(
            "while [ ! -f '{}' ]; do sleep 0.02; done; touch '{}'",
            release.display(),
            completed.display()
        ),
        format!(
            "while (-not (Test-Path -LiteralPath '{release_literal}')) {{ Start-Sleep -Milliseconds 20 }}; New-Item -ItemType File -Force -Path '{completed_literal}' | Out-Null"
        ),
    );
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        CURRENT_EXECUTION_JOB.scope(
            Some(parent.clone()),
            CURRENT_SESSION_ID.scope(
                parent.session_id.clone(),
                CURRENT_CONTEXT_ID.scope(
                    parent.context_id.clone(),
                    CURRENT_ATTEMPT_ID.scope(
                        parent.activation_id.clone(),
                        tool.execute(
                            &serde_json::json!({
                                "command": command,
                                "background": true,
                                "keep_running": true
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        ),
    )
    .await
    .expect("explicit background spawn did not return its managed receipt")
    .unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(receipt["execution"], "background");
    assert_eq!(receipt["background_source"], "explicit_parameter");
    assert_eq!(receipt["completion_pending"], true);
    assert!(
        !completed.exists(),
        "spawn receipt was confused with completion"
    );
    let task_id = receipt["task_id"].as_str().unwrap();
    let running = store.get_execution_job(task_id).await.unwrap().unwrap();
    assert_eq!(running.status, ExecutionJobStatus::Running);
    assert!(running.side_effect_started_at.is_some());
    assert_eq!(running.request["keep_running"], true);
    assert!(
        running.request.get("process_group_id").is_none(),
        "spawn-time process identity must not be forged into the immutable pre-spawn request"
    );
    let live_process_group = get_tasks_map().get(task_id).unwrap().pgid;
    assert_eq!(
        crate::execution::execution_job_process_group_id(&running),
        Some(live_process_group),
        "the fenced post-spawn ownership checkpoint must expose the real process group"
    );
    let progress: serde_json::Value =
        serde_json::from_str(running.progress_ref.as_deref().unwrap()).unwrap();
    assert_eq!(progress["kind"], "local_background_process");
    assert_eq!(progress["process_group_id"], live_process_group);
    tokio::fs::write(&release, b"release").await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while !completed.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let terminal = store.get_execution_job(task_id).await.unwrap().unwrap();
            if terminal.status.is_terminal() {
                assert_eq!(terminal.status, ExecutionJobStatus::Succeeded);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the keep-running service owner did not commit its natural terminal state");
}

#[tokio::test]
async fn edge_scoped_background_exec_detaches_stream_and_has_one_local_terminal_owner() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (terminal_tx, mut terminal_rx) = tokio::sync::mpsc::channel(4);
    bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let terminal_tx = terminal_tx.clone();
            Box::pin(async move { terminal_tx.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let scheduler = start_test_durable_background_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let workspace = TempDir::new().unwrap();
    let completed = workspace.path().join("edge-background-completed");
    let tool = ExecuteCommandTool::new_with_permissions_and_scheduler(
        Arc::clone(&bus),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: workspace
                .path()
                .join("artifacts")
                .to_string_lossy()
                .into_owned(),
            timeout_notify_enabled: false,
            ..BackgroundTaskConfig::default()
        }),
        broker_from_config(permissive_security()),
        30,
        Some(scheduler),
    );
    let (output_tx, mut output_rx) = tokio::sync::mpsc::channel(1);
    let completed_literal = powershell_test_literal(completed.display().to_string());
    let command = platform_test_shell_command(
        format!(
            "sleep 0.05; i=0; while [ \"$i\" -lt 20000 ]; do printf '0123456789abcdef0123456789abcdef\\n'; i=$((i + 1)); done; touch '{}'",
            completed.display()
        ),
        format!(
            "Start-Sleep -Milliseconds 50; [Console]::Out.Write(('0123456789abcdef0123456789abcdef' + [Environment]::NewLine) * 20000); New-Item -ItemType File -Force -Path '{completed_literal}' | Out-Null"
        ),
    );

    // Edge execution intentionally has no CURRENT_EXECUTION_JOB: the
    // central Runtime owns the remote parent Job. The local Scheduler may
    // support durable Jobs for ordinary local execution, but that must not
    // make it invent or retry an uncreated Edge-local child Job.
    let result = CURRENT_TOOL_OUTPUT_SINK
        .scope(
            Some(output_tx),
            CURRENT_SESSION_ID.scope(
                "edge-session:target-a".to_string(),
                CURRENT_CONTEXT_ID.scope(
                    "edge-context:node-a".to_string(),
                    CURRENT_ATTEMPT_ID.scope(
                        "edge-parent-job".to_string(),
                        tool.execute(
                            &serde_json::json!({
                                "command": command,
                                "wait_ms": 10,
                                "keep_running": true
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let result: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["execution"], "background", "{result}");
    let task_id = result["task_id"].as_str().unwrap().to_string();

    // This is the Edge worker's parent/child boundary: accepted chunks
    // remain drainable, but sender EOF is not awaited. Pipe monitors must
    // continue consuming the child after this receiver closes.
    output_rx.close();
    while output_rx.recv().await.is_some() {}

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !completed.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("background child stopped making progress after Edge stream closure");
    let terminal = tokio::time::timeout(std::time::Duration::from_secs(5), terminal_rx.recv())
        .await
        .expect("Edge-local background terminal fact was not emitted")
        .expect("terminal subscription closed unexpectedly");
    assert_eq!(terminal.payload["task_id"], task_id);
    assert_eq!(terminal.payload["task_status"], "succeeded");
    assert_eq!(terminal.payload["exit_code"], 0);
    assert!(
        store.get_execution_job(&task_id).await.unwrap().is_none(),
        "Edge-local process must not masquerade as a locally durable ExecutionJob"
    );
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(
        terminal_rx.try_recv().is_err(),
        "one physical background exit produced duplicate terminal facts"
    );
}

#[tokio::test]
async fn cancelling_exec_future_terminates_the_whole_process_group() {
    let workspace = TempDir::new().unwrap();
    let artifacts = workspace.path().join("artifacts");
    let started = workspace.path().join("started");
    let tool = Arc::new(ExecuteCommandTool::new_with_configs(
        Arc::new(crate::event::InMemoryEventBus::new()),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: artifacts.to_string_lossy().into_owned(),
            ..BackgroundTaskConfig::default()
        }),
        permissive_security(),
        30,
    ));
    let started_literal = powershell_test_literal(started.display().to_string());
    let command = platform_test_shell_command(
        format!(
            "/bin/sh -c 'sleep 30 & child=$!; printf \"%s %s\\n\" \"$$\" \"$child\" > \"{}\"; wait \"$child\"'",
            started.display()
        ),
        format!(
            "$child = Start-Process -FilePath \"$PSHOME\\powershell.exe\" -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 30') -PassThru; Set-Content -LiteralPath '{started_literal}' -Value \"$PID $($child.Id)\"; Wait-Process -Id $child.Id"
        ),
    );
    let arguments = serde_json::json!({
        "command": command.clone(),
        "wait_ms": 10_000
    })
    .to_string();
    let execution = {
        let tool = Arc::clone(&tool);
        tokio::spawn(async move { tool.execute(&arguments).await })
    };

    let startup_deadline = if cfg!(windows) {
        tokio::time::Duration::from_secs(8)
    } else {
        tokio::time::Duration::from_secs(2)
    };
    let process_ids = tokio::time::timeout(startup_deadline, async {
        loop {
            if let Ok(marker) = std::fs::read_to_string(&started) {
                let process_ids = marker
                    .split_whitespace()
                    .filter_map(|value| value.parse::<i32>().ok())
                    .collect::<Vec<_>>();
                if process_ids.len() == 2 {
                    break process_ids;
                }
            }
            tokio::time::sleep(tokio::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("exec process should publish readable process IDs before cancellation");
    assert_eq!(process_ids.len(), 2, "unexpected process marker");
    let wrapper_pid = get_tasks_map()
        .iter()
        .find(|task| task.cmd_str == command)
        .map(|task| task.pgid)
        .expect("exec wrapper must be registered before cancellation");
    execution.abort();
    let _ = execution.await;

    let terminated = tokio::time::timeout(tokio::time::Duration::from_secs(8), async {
        loop {
            let any_alive = process_ids.iter().any(|process_id| {
                crate::execution::local_process_id_exists(*process_id).unwrap_or(true)
            });
            if !any_alive {
                break;
            }
            tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    if terminated.is_err() {
        let alive = process_ids
            .iter()
            .copied()
            .filter(|process_id| {
                crate::execution::local_process_id_exists(*process_id).unwrap_or(true)
            })
            .collect::<Vec<_>>();
        let wrapper_alive = crate::execution::local_process_id_exists(wrapper_pid).unwrap_or(true);
        let forced_cleanup = terminate_process_tree(wrapper_pid);
        panic!(
            "aborted exec future left its shell or a descendant process running: wrapper={wrapper_pid}, wrapper_alive={wrapper_alive}, forced_cleanup={forced_cleanup:?}, all={process_ids:?}, alive={alive:?}"
        );
    }

    assert!(started.exists());
    assert!(process_ids.iter().all(|process_id| {
        !crate::execution::local_process_id_exists(*process_id).unwrap_or(true)
    }));
}

#[tokio::test]
async fn durable_background_process_completion_commits_one_terminal_event_and_outbox() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let scheduler = start_test_durable_background_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let artifacts = TempDir::new().unwrap();
    let tool = ExecuteCommandTool::new_with_permissions_and_scheduler(
        Arc::clone(&bus),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: artifacts.path().to_string_lossy().to_string(),
            timeout_notify_enabled: false,
            ..BackgroundTaskConfig::default()
        }),
        broker_from_config(permissive_security()),
        30,
        Some(Arc::clone(&scheduler)),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-durable-background-success",
            "exec-call-durable-background-success",
        )
        .unwrap(),
        activation_id: "activation-durable-background-success".to_string(),
        thread_id: "thread-durable-background-success".to_string(),
        agent_id: "agent-durable-background-success".to_string(),
        context_id: "context-durable-background-success".to_string(),
        session_id: "session-durable-background-success".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-durable-background-success".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-durable-background-success",
        "trigger-durable-background-success",
    )
    .await;
    let command = platform_test_shell_command(
        "sleep 0.2 && printf durable-done",
        "Start-Sleep -Milliseconds 200; [Console]::Out.Write('durable-done')",
    );
    let result = CURRENT_EXECUTION_JOB
        .scope(
            Some(parent.clone()),
            CURRENT_SESSION_ID.scope(
                parent.session_id.clone(),
                CURRENT_CONTEXT_ID.scope(
                    parent.context_id.clone(),
                    CURRENT_ATTEMPT_ID.scope(
                        parent.activation_id.clone(),
                        tool.execute(
                            &serde_json::json!({
                                "command": command,
                                "wait_ms": 10
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let result: serde_json::Value = serde_json::from_str(&result).unwrap();
    let task_id = result["task_id"].as_str().unwrap().to_string();
    assert_eq!(result["execution"], "background");

    let completion_deadline = if cfg!(windows) {
        std::time::Duration::from_secs(8)
    } else {
        std::time::Duration::from_secs(3)
    };
    let completion = tokio::time::timeout(completion_deadline, receiver.recv())
        .await
        .expect("background process must complete")
        .expect("completion channel must remain open");
    assert_eq!(completion.payload["task_id"], task_id);
    assert_eq!(completion.payload["task_status"], "succeeded");
    assert_eq!(completion.payload["exit_code"], 0);
    let terminal = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(terminal.status, ExecutionJobStatus::Succeeded);
    assert_eq!(
        terminal.result_event_id.as_deref(),
        Some(completion.id.as_str())
    );
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(completion.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|signal| signal.event_id == completion.id)
            .count(),
        1
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), receiver.recv())
            .await
            .is_err(),
        "one physical completion must not produce duplicate wakes"
    );
    get_tasks_map().remove(&task_id);
}

#[tokio::test]
async fn background_completion_escalates_to_session_after_owner_thread_is_terminal() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    {
        let sender = sender.clone();
        bus.subscribe(
            "chat/tool_output".to_string(),
            Arc::new(move |event| {
                let sender = sender.clone();
                Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
            }),
        );
    }
    bus.subscribe(
        "runtime/background_wake".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let scheduler = start_test_durable_background_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-terminal-owner-background",
            "exec-call-terminal-owner-background",
        )
        .unwrap(),
        activation_id: "activation-terminal-owner-background".to_string(),
        thread_id: "thread-terminal-owner-background".to_string(),
        agent_id: "agent-terminal-owner-background".to_string(),
        context_id: "context-terminal-owner-background".to_string(),
        session_id: "session-terminal-owner-background".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-terminal-owner-background".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-terminal-owner-background",
        "trigger-terminal-owner-background",
    )
    .await;

    let manager = scheduler.execution_jobs.as_ref().unwrap();
    let child_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_call_id).unwrap();
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": task_id,
                "command": "service-owned-by-terminal-thread",
                "process_group_id": 424242,
                "artifact_path": "/tmp/terminal-owner-background.log",
                "started_at": chrono::Utc::now(),
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "terminal-owner-background-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "terminal-owner-background-worker",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    job = applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: Some("/tmp/terminal-owner-background.log"),
                },
            )
            .await
            .unwrap(),
        "side-effect boundary",
    )
    .unwrap();
    job = applied_background_job(
        manager
            .request_cancel(&job.id, job.revision, Some("owner already terminal"))
            .await
            .unwrap(),
        "cancel request",
    )
    .unwrap();
    assert!(job.cancel_requested_at.is_some());

    let owner = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    let owner = match store
        .update_thread(
            &owner.id,
            owner.revision,
            None,
            Some(ThreadLifecycle::Completed),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected Thread mutation: {other:?}"),
    };
    assert_eq!(owner.lifecycle, ThreadLifecycle::Completed);

    assert!(scheduler
        .finish_background_execution(&task_id, -9, "", "")
        .await
        .unwrap());
    let completion = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .expect("terminal result Event must still be dispatched")
        .expect("completion channel must remain open");
    assert_eq!(completion.topic, "chat/tool_output");
    assert_eq!(completion.payload["task_status"], "cancelled");
    let terminal = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(terminal.status, ExecutionJobStatus::Cancelled);
    assert_eq!(
        terminal.result_event_id.as_deref(),
        Some(completion.id.as_str())
    );
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == completion.id)
            .count(),
        0,
        "a terminal owner Thread must not receive a new Direct Signal"
    );

    let wake = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .expect(
            "a terminal background result must escalate to the owning Session as a Runtime Wake",
        )
        .expect("wake channel must remain open");
    assert_eq!(wake.topic, "runtime/background_wake");
    assert_eq!(wake.event_type, crate::event::TYPE_RUNTIME_WAKE);
    assert_eq!(wake.payload["event"], "background_task_terminal");
    assert_eq!(wake.payload["wake_kind"], "terminal_result");
    assert_eq!(wake.payload["task_status"], "cancelled");
    assert_eq!(wake.payload["session_id"], parent.session_id);
    assert_eq!(wake.payload["context_id"], parent.context_id);
    assert_eq!(wake.payload["source_thread_id"], parent.thread_id);
    assert_eq!(wake.payload["source_activation_id"], parent.activation_id);
    assert_eq!(wake.payload["result_event_id"], completion.id);
    assert_eq!(wake.payload["wake_policy"], "session_fallback");
    assert!(wake.payload.get("thread_id").is_none());
    assert!(wake.payload.get("activation_id").is_none());
    assert!(wake.payload.get("root_turn_id").is_none());
    let wake_signal_count = store
        .list_context_thread_signals(&parent.context_id, None)
        .await
        .unwrap()
        .into_iter()
        .filter(|signal| signal.event_id == wake.id)
        .count();
    assert_eq!(wake_signal_count, 1);
    let owning_after = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    assert_eq!(owning_after.lifecycle, ThreadLifecycle::Completed);
}

#[tokio::test]
async fn terminal_supervisor_owned_child_completion_is_not_session_escalated() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    {
        let sender = sender.clone();
        bus.subscribe(
            "chat/tool_output".to_string(),
            Arc::new(move |event| {
                let sender = sender.clone();
                Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
            }),
        );
    }
    bus.subscribe(
        "runtime/background_wake".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let scheduler = start_test_durable_background_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-attached-owner-background",
            "exec-call-attached-owner-background",
        )
        .unwrap(),
        activation_id: "activation-attached-owner-background".to_string(),
        thread_id: "thread-attached-owner-background".to_string(),
        agent_id: "agent-attached-owner-background".to_string(),
        context_id: "context-attached-owner-background".to_string(),
        session_id: "session-attached-owner-background".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-attached-owner-background".to_string(),
    };
    seed_test_execution_route_with(
        &store,
        &parent,
        "root-attached-owner-background",
        "trigger-attached-owner-background",
        ThreadSupervision::attached(
            "thread-attached-supervisor",
            1,
            "eval-attached-owner-background",
        ),
    )
    .await;

    let manager = scheduler.execution_jobs.as_ref().unwrap();
    let child_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_call_id).unwrap();
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": task_id,
                "command": "service-owned-by-attached-child",
                "process_group_id": 464646,
                "artifact_path": "/tmp/attached-owner-background.log",
                "started_at": chrono::Utc::now(),
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "attached-owner-background-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "attached-owner-background-worker",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    job = applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: Some("/tmp/attached-owner-background.log"),
                },
            )
            .await
            .unwrap(),
        "side-effect boundary",
    )
    .unwrap();
    job = applied_background_job(
        manager
            .request_cancel(
                &job.id,
                job.revision,
                Some("attached child already terminal"),
            )
            .await
            .unwrap(),
        "cancel request",
    )
    .unwrap();
    assert!(job.cancel_requested_at.is_some());

    let owner = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    assert_eq!(
        owner.supervision.supervisor_kind,
        ThreadSupervisorKind::Thread
    );
    let owner = match store
        .update_thread(
            &owner.id,
            owner.revision,
            None,
            Some(ThreadLifecycle::Completed),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected Thread mutation: {other:?}"),
    };
    assert_eq!(owner.lifecycle, ThreadLifecycle::Completed);

    assert!(scheduler
        .finish_background_execution(&task_id, -9, "", "")
        .await
        .unwrap());
    let completion = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .expect("terminal result Event must still be dispatched")
        .expect("completion channel must remain open");
    assert_eq!(completion.topic, "chat/tool_output");
    assert_eq!(completion.payload["task_status"], "cancelled");
    let terminal = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(terminal.status, ExecutionJobStatus::Cancelled);
    assert_eq!(
        terminal.result_event_id.as_deref(),
        Some(completion.id.as_str())
    );
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == completion.id)
            .count(),
        0,
        "a terminal attached child must not receive a new Direct Signal"
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), receiver.recv())
            .await
            .is_err(),
        "a terminal supervisor-owned attached child must not Session-escalate its result"
    );
    let owning_after = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    assert_eq!(owning_after.lifecycle, ThreadLifecycle::Completed);
}

#[tokio::test]
async fn durable_background_execution_is_authoritative_and_cancelled_after_pgid_exit() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let scheduler = start_test_durable_background_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let artifacts = TempDir::new().unwrap();
    let tool = ExecuteCommandTool::new_with_permissions_and_scheduler(
        Arc::clone(&bus),
        Arc::new(BackgroundTaskConfig {
            artifact_dir: artifacts.path().to_string_lossy().to_string(),
            timeout_notify_enabled: false,
            ..BackgroundTaskConfig::default()
        }),
        broker_from_config(permissive_security()),
        30,
        Some(Arc::clone(&scheduler)),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-durable-background",
            "exec-call-durable-background",
        )
        .unwrap(),
        activation_id: "activation-durable-background".to_string(),
        thread_id: "thread-durable-background".to_string(),
        agent_id: "agent-durable-background".to_string(),
        context_id: "context-durable-background".to_string(),
        session_id: "session-durable-background".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-durable-background".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-durable-background",
        "trigger-durable-background",
    )
    .await;
    let command = platform_test_shell_command("sleep 30", "Start-Sleep -Seconds 30");
    let result = CURRENT_EXECUTION_JOB
        .scope(
            Some(parent.clone()),
            CURRENT_SESSION_ID.scope(
                parent.session_id.clone(),
                CURRENT_CONTEXT_ID.scope(
                    parent.context_id.clone(),
                    CURRENT_ATTEMPT_ID.scope(
                        parent.activation_id.clone(),
                        CURRENT_CAUSAL_ROUTE.scope(
                            Some(ToolCausalRoute {
                                thread_id: parent.thread_id.clone(),
                                activation_id: parent.activation_id.clone(),
                                model_attempt_id: None,
                                root_turn_id: "root-durable-background".to_string(),
                                trigger_event_id: "trigger-durable-background".to_string(),
                                trigger_sequence: 7,
                            }),
                            tool.execute(
                                &serde_json::json!({
                                    "command": command,
                                    "wait_ms": 10
                                })
                                .to_string(),
                            ),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let result: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["execution"], "background");
    let task_id = result["task_id"].as_str().unwrap().to_string();
    assert!(task_id.starts_with("job_"));

    let running = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(running.status, ExecutionJobStatus::Running);
    assert_eq!(running.tool_name, "exec/background");
    assert!(running.side_effect_started_at.is_some());

    let status = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            TaskStatusTool::new(Arc::clone(&scheduler))
                .execute(&serde_json::json!({ "task_id": task_id }).to_string()),
        )
        .await
        .unwrap();
    let status: serde_json::Value = serde_json::from_str(&status).unwrap();
    assert_eq!(status["task"]["status"], "running");
    assert_eq!(status["task"]["live_owner"], true);

    let waiting = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            CheckTaskAfterTool::new(Arc::clone(&scheduler), 60).execute(
                &serde_json::json!({ "task_id": task_id, "check_after_secs": 1 }).to_string(),
            ),
        )
        .await
        .unwrap();
    let waiting: serde_json::Value = serde_json::from_str(&waiting).unwrap();
    assert_eq!(waiting["waiting"], true);
    let replaced_wait = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            CheckTaskAfterTool::new(Arc::clone(&scheduler), 60).execute(
                &serde_json::json!({ "task_id": task_id, "check_after_secs": 1 }).to_string(),
            ),
        )
        .await
        .unwrap();
    let replaced_wait: serde_json::Value = serde_json::from_str(&replaced_wait).unwrap();
    assert_eq!(replaced_wait["waiting"], true);
    let checkpoint = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
        .await
        .expect("wait timer must wake without polling")
        .expect("wait checkpoint channel must remain open");
    assert_eq!(checkpoint.payload["event"], "background_task_check_due");
    assert_eq!(checkpoint.payload["task_status"], "running");
    assert_eq!(
        store
            .get_execution_job(&task_id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ExecutionJobStatus::Running,
        "wait checkpoint must not terminate the child ExecutionJob"
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), receiver.recv())
            .await
            .is_err(),
        "replacing a wait timer generation must not produce duplicate wakes"
    );

    let killed = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            KillTaskTool::new(Arc::clone(&scheduler))
                .execute(&serde_json::json!({ "task_id": task_id }).to_string()),
        )
        .await
        .unwrap();
    let killed: serde_json::Value = serde_json::from_str(&killed).unwrap();
    assert_eq!(killed["status"], "cancel_requested");
    assert_eq!(killed["killed"], true);

    let completion = tokio::time::timeout(std::time::Duration::from_secs(3), receiver.recv())
        .await
        .expect("cancelled process must emit one durable completion")
        .expect("completion channel must remain open");
    assert_eq!(completion.payload["task_id"], task_id);
    assert_eq!(completion.payload["task_status"], "cancelled");
    assert_eq!(completion.payload["tool_name"], "exec/background");

    let terminal = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(terminal.status, ExecutionJobStatus::Cancelled);
    assert_eq!(
        terminal.result_event_id.as_deref(),
        Some(completion.id.as_str())
    );
    assert!(
        !scheduler
            .finish_background_execution(&task_id, -9, "", "")
            .await
            .unwrap(),
        "terminal replay must not emit another completion"
    );
    let completion_events = store
        .query(QueryFilter {
            event_id: Some(completion.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(completion_events.len(), 1);
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == completion.id)
            .count(),
        1,
        "durable background terminal outcome must wake its owner through one Direct Signal"
    );

    get_tasks_map().remove(&task_id);
    let terminal_status = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            TaskStatusTool::new(Arc::clone(&scheduler))
                .execute(&serde_json::json!({ "task_id": task_id }).to_string()),
        )
        .await
        .unwrap();
    let terminal_status: serde_json::Value = serde_json::from_str(&terminal_status).unwrap();
    assert_eq!(terminal_status["task"]["status"], "cancelled");
    assert_eq!(terminal_status["task"]["live_owner"], false);
    let terminal_list = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            ListTasksTool::new(Arc::clone(&scheduler))
                .execute(&serde_json::json!({ "include_finished": true }).to_string()),
        )
        .await
        .unwrap();
    let terminal_list: serde_json::Value = serde_json::from_str(&terminal_list).unwrap();
    assert_eq!(terminal_list["count"], 1);
    assert_eq!(terminal_list["tasks"][0]["status"], "cancelled");
    let terminal_check = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            CheckTaskAfterTool::new(Arc::clone(&scheduler), 60)
                .execute(&serde_json::json!({ "task_id": task_id }).to_string()),
        )
        .await
        .unwrap();
    let terminal_check: serde_json::Value = serde_json::from_str(&terminal_check).unwrap();
    assert_eq!(terminal_check["scheduled"], false);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), receiver.recv())
            .await
            .is_err(),
        "terminal wait must not poll or wake the Thread again"
    );
}

#[tokio::test]
async fn restart_marks_unowned_background_job_lost_and_controls_read_store() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let manager = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new_with_execution_jobs(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timers),
            Arc::clone(&manager),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    scheduler.register_timer_handler().unwrap();
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-restart-background",
            "exec-call-restart-background",
        )
        .unwrap(),
        activation_id: "activation-restart-background".to_string(),
        thread_id: "thread-restart-background".to_string(),
        agent_id: "agent-restart-background".to_string(),
        context_id: "context-restart-background".to_string(),
        session_id: "session-restart-background".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-restart-background".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-restart-background",
        "trigger-restart-background",
    )
    .await;
    let child_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_call_id).unwrap();
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": task_id,
                "command": "long-running-before-restart",
                "process_group_id": 424242,
                "artifact_path": "/tmp/restart-background.log",
                "started_at": chrono::Utc::now(),
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "restart-background-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "dead-runtime",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    job = applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: Some("/tmp/restart-background.log"),
                },
            )
            .await
            .unwrap(),
        "side-effect boundary",
    )
    .unwrap();
    assert_eq!(job.status, ExecutionJobStatus::Running);
    assert!(!get_tasks_map().contains_key(&task_id));

    // The parent `exec` Action has already returned the detached-task
    // receipt by the time a real Runtime can restart.  Only the child
    // process is still physically outstanding.  Keep the fixture faithful
    // to that boundary so restart reconciliation cannot manufacture an
    // unrelated lost parent Action.
    let parent_job = manager
        .store()
        .get_execution_job(&parent.parent_job_id)
        .await
        .unwrap()
        .unwrap();
    let parent_claim_token = format!("test-parent-claim-{}", parent.activation_id);
    let parent_terminal = applied_background_job(
        manager
            .finish(
                &parent_job.id,
                parent_job.revision,
                Some(&parent_claim_token),
                JobOutcome::Succeeded {
                    result_event_id: None,
                    result_refs: Vec::new(),
                    exit_code: None,
                },
            )
            .await
            .unwrap(),
        "parent detached receipt",
    )
    .unwrap();
    assert_eq!(parent_terminal.status, ExecutionJobStatus::Succeeded);

    let recovery = manager
        .reconcile_startup(
            crate::memory::WorkerCoordinationMode::ExclusiveProcess,
            store.as_ref(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(recovery.lost_receipts.len(), 1);
    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        0,
        "replaying startup recovery must not arm a duplicate Thread Signal"
    );
    let owner = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    let owner = match store
        .update_thread(
            &owner.id,
            owner.revision,
            None,
            Some(ThreadLifecycle::Completed),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected Thread mutation: {other:?}"),
    };
    assert_eq!(owner.lifecycle, ThreadLifecycle::Completed);
    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        0,
        "startup recovery must not redeliver historical background results to a terminal Thread"
    );
    let lost = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(lost.status, ExecutionJobStatus::Lost);
    let lost_event_id = lost.result_event_id.as_deref().unwrap();
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(lost_event_id.to_string()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|signal| signal.event_id == lost_event_id)
            .count(),
        1,
        "the immutable background outcome must materialize exactly one Thread Signal"
    );

    let status = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            TaskStatusTool::new(Arc::clone(&scheduler))
                .execute(&serde_json::json!({ "task_id": task_id }).to_string()),
        )
        .await
        .unwrap();
    let status: serde_json::Value = serde_json::from_str(&status).unwrap();
    assert_eq!(status["task"]["status"], "lost");
    assert_eq!(status["task"]["live_owner"], false);

    let listed = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            ListTasksTool::new(Arc::clone(&scheduler))
                .execute(&serde_json::json!({ "include_finished": true }).to_string()),
        )
        .await
        .unwrap();
    let listed: serde_json::Value = serde_json::from_str(&listed).unwrap();
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["tasks"][0]["task_id"], task_id);

    let checked = CURRENT_CONTEXT_ID
        .scope(
            parent.context_id.clone(),
            CheckTaskAfterTool::new(Arc::clone(&scheduler), 60)
                .execute(&serde_json::json!({ "task_id": task_id }).to_string()),
        )
        .await
        .unwrap();
    let checked: serde_json::Value = serde_json::from_str(&checked).unwrap();
    assert_eq!(checked["scheduled"], false);
    assert_eq!(checked["task"]["status"], "lost");

    let timer_id = background_wake_timer_id(&task_id);
    timers.start();
    scheduler
        .timers
        .schedule(NewRuntimeTimer {
            id: timer_id.clone(),
            generation: 1,
            kind: RuntimeTimerKind::BackgroundWake,
            owner_id: task_id,
            due_at: chrono::Utc::now(),
            payload: serde_json::json!({
                "generation": 1,
                "wait_secs": 60,
                "wake_source": "restart-test"
            }),
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if store
                .get_runtime_timer(&timer_id)
                .await
                .unwrap()
                .is_some_and(|timer| timer.status == crate::memory::RuntimeTimerStatus::Fired)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), receiver.recv())
            .await
            .is_err(),
        "lost Job 的陈旧 wait timer 不得伪造仍在运行 observation"
    );
}

#[tokio::test]
async fn online_reconciliation_closes_an_expired_edge_background_owner() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let scheduler = start_test_durable_background_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let manager = scheduler.execution_jobs.as_ref().unwrap();
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-expired-edge-background",
            "exec-call-expired-edge-background",
        )
        .unwrap(),
        activation_id: "activation-expired-edge-background".to_string(),
        thread_id: "thread-expired-edge-background".to_string(),
        agent_id: "agent-expired-edge-background".to_string(),
        context_id: "context-expired-edge-background".to_string(),
        session_id: "session-expired-edge-background".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-expired-edge-background".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-expired-edge-background",
        "trigger-expired-edge-background",
    )
    .await;

    let child_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_call_id).unwrap();
    let claim_token = "expired-edge-background-claim";
    let mut job = scheduler
        .reserve_edge_execution(
            &task_id,
            &parent,
            serde_json::json!({
                "kind": "background_exec",
                "parent_job_id": parent.parent_job_id,
                "task_id": task_id,
                "background_source": "explicit_parameter",
                "owner_kind": "edge_worker",
                "artifact_path": "edge://node-expired/task/output",
            }),
            "edge-worker-expired",
            claim_token,
            30,
        )
        .await
        .unwrap();
    let checkpoint = crate::execution::edge_background_process_progress_ref(
        "node-expired",
        4242,
        "/edge/archive/expired.log",
    );
    job = applied_background_job(
        scheduler
            .heartbeat_edge_execution(
                &job.id,
                job.revision,
                claim_token,
                30,
                true,
                Some(&checkpoint),
            )
            .await
            .unwrap(),
        "Edge physical-owner checkpoint",
    )
    .unwrap();

    let live = manager
        .reconcile_expired_edge_background_jobs(
            crate::memory::WorkerCoordinationMode::SharedHostLeases,
            store.as_ref(),
            None,
            chrono::Utc::now(),
        )
        .await
        .unwrap();
    assert_eq!(live, crate::execution::RestartReconcileReport::default());
    assert_eq!(
        store
            .get_execution_job(&task_id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ExecutionJobStatus::Running
    );

    let after_lease = job.lease_expires_at.unwrap() + chrono::Duration::milliseconds(1);
    let recovery = manager
        .reconcile_expired_edge_background_jobs(
            crate::memory::WorkerCoordinationMode::SharedHostLeases,
            store.as_ref(),
            None,
            after_lease,
        )
        .await
        .unwrap();
    assert_eq!(recovery.lost_receipts.len(), 1);
    assert!(recovery.requeue_receipts.is_empty());
    let terminal = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(terminal.status, ExecutionJobStatus::Lost);
    assert!(terminal
        .error
        .as_deref()
        .is_some_and(|reason| reason.contains("owner lease expired")));
    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        1,
        "the online terminal fact must be delivered through the ordinary durable outbox"
    );
}

#[tokio::test]
async fn restart_closes_cancel_requested_background_when_local_process_is_absent() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let manager = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new_with_execution_jobs(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            timers,
            Arc::clone(&manager),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-cancelled-restart-background",
            "exec-call-cancelled-restart-background",
        )
        .unwrap(),
        activation_id: "activation-cancelled-restart-background".to_string(),
        thread_id: "thread-cancelled-restart-background".to_string(),
        agent_id: "agent-cancelled-restart-background".to_string(),
        context_id: "context-cancelled-restart-background".to_string(),
        session_id: "session-cancelled-restart-background".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-cancelled-restart-background".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-cancelled-restart-background",
        "trigger-cancelled-restart-background",
    )
    .await;
    let child_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_call_id).unwrap();
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": task_id,
                "command": "cancelled-before-restart",
                "process_group_id": i32::MAX,
                "artifact_path": "/tmp/cancelled-restart-background.log",
                "started_at": chrono::Utc::now(),
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "cancelled-restart-background-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "dead-runtime",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    job = applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: Some("/tmp/cancelled-restart-background.log"),
                },
            )
            .await
            .unwrap(),
        "side-effect boundary",
    )
    .unwrap();
    let cancellation = scheduler
        .request_cancel_and_signal(&job.id, &parent.context_id)
        .await
        .expect("a peer Runtime must durably request cancellation without a local PGID");
    assert_eq!(cancellation["status"], "cancel_requested");
    assert_eq!(cancellation["owner_local"], false);
    assert_eq!(cancellation["reason"], "owned_by_another_runtime");
    job = store.get_execution_job(&job.id).await.unwrap().unwrap();
    assert_eq!(job.status, ExecutionJobStatus::Running);
    assert!(job.cancel_requested_at.is_some());
    assert!(job
        .lease_expires_at
        .is_some_and(|lease| lease > chrono::Utc::now()));

    let recovery = manager
        .reconcile_startup(
            crate::memory::WorkerCoordinationMode::SharedHostLeases,
            store.as_ref(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(recovery.recovered_receipts.len(), 1);
    let terminal = store.get_execution_job(&task_id).await.unwrap().unwrap();
    assert_eq!(terminal.status, ExecutionJobStatus::Cancelled);
    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        0,
        "replaying cancelled recovery must not arm a duplicate Thread Signal"
    );
    let event_id = terminal.result_event_id.unwrap();
    let event = store
        .query(QueryFilter {
            event_id: Some(event_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .expect("cancelled recovery event");
    assert_eq!(event.payload["task_status"], "cancelled");
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == event_id)
            .count(),
        1,
        "the repaired terminal fact must release the exact owning Thread wait"
    );
}

#[tokio::test]
async fn restart_closes_running_job_from_already_durable_result_event() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let manager = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let route = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id("activation-result-first", "parent-call").unwrap(),
        activation_id: "activation-result-first".to_string(),
        thread_id: "thread-result-first".to_string(),
        agent_id: "agent-result-first".to_string(),
        context_id: "context-result-first".to_string(),
        session_id: "session-result-first".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "parent-call".to_string(),
    };
    seed_test_execution_route(&store, &route, "root-result-first", "trigger-result-first").await;
    let parent_job = manager
        .store()
        .get_execution_job(&route.parent_job_id)
        .await
        .unwrap()
        .unwrap();
    let parent_claim_token = format!("test-parent-claim-{}", route.activation_id);
    applied_background_job(
        manager
            .finish(
                &parent_job.id,
                parent_job.revision,
                Some(&parent_claim_token),
                JobOutcome::Succeeded {
                    result_event_id: None,
                    result_refs: Vec::new(),
                    exit_code: None,
                },
            )
            .await
            .unwrap(),
        "finish parent",
    )
    .unwrap();

    let tool_call_id = "call-read-result-first";
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: route.activation_id.clone(),
            thread_id: route.thread_id.clone(),
            agent_id: route.agent_id.clone(),
            context_id: route.context_id.clone(),
            session_id: route.session_id.clone(),
            initiating_principal_id: None,
            target_id: route.target_id.clone(),
            tool_call_id: tool_call_id.to_string(),
            tool_name: "read".to_string(),
            request: serde_json::json!({"path": "README.md"}),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "claim-read-result-first";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "dead-runtime",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim read",
    )
    .unwrap();
    job = applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: None,
                },
            )
            .await
            .unwrap(),
        "read side-effect boundary",
    )
    .unwrap();
    assert_eq!(job.status, ExecutionJobStatus::Running);

    let output = Event::new(
        format!("output_{}_{}", route.activation_id, tool_call_id),
        "System-Tool".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::Map::from_iter([
            (
                "context_id".to_string(),
                serde_json::json!(route.context_id),
            ),
            (
                "session_id".to_string(),
                serde_json::json!(route.session_id),
            ),
            (
                "activation_id".to_string(),
                serde_json::json!(route.activation_id),
            ),
            ("thread_id".to_string(), serde_json::json!(route.thread_id)),
            (
                "attempt_id".to_string(),
                serde_json::json!(route.activation_id),
            ),
            ("tool_call_id".to_string(), serde_json::json!(tool_call_id)),
            ("caused_by".to_string(), serde_json::json!(tool_call_id)),
            ("tool_name".to_string(), serde_json::json!("read")),
            ("tool_status".to_string(), serde_json::json!("success")),
            (
                "action_group_id".to_string(),
                serde_json::json!("group-result-first"),
            ),
            (
                "text".to_string(),
                serde_json::json!("[path=README.md]\ncontents"),
            ),
        ]),
    );
    store.append(output.clone()).await.unwrap();

    // A crash may happen even earlier: the immutable tool result can win
    // while the Job projection is still queued and has never held a claim.
    // Startup recovery must adopt that fact without weakening normal
    // worker-fenced completion.
    let queued_call_id = "call-read-result-before-claim";
    let queued_job = manager
        .ensure(ExecutionJobSpec {
            activation_id: route.activation_id.clone(),
            thread_id: route.thread_id.clone(),
            agent_id: route.agent_id.clone(),
            context_id: route.context_id.clone(),
            session_id: route.session_id.clone(),
            initiating_principal_id: None,
            target_id: route.target_id.clone(),
            tool_call_id: queued_call_id.to_string(),
            tool_name: "read".to_string(),
            request: serde_json::json!({"path": "Cargo.toml"}),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        })
        .await
        .unwrap();
    assert_eq!(queued_job.status, ExecutionJobStatus::Queued);
    let queued_output = Event::new(
        format!("output_{}_{}", route.activation_id, queued_call_id),
        "System-Tool".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::Map::from_iter([
            (
                "context_id".to_string(),
                serde_json::json!(route.context_id),
            ),
            (
                "session_id".to_string(),
                serde_json::json!(route.session_id),
            ),
            (
                "activation_id".to_string(),
                serde_json::json!(route.activation_id),
            ),
            ("thread_id".to_string(), serde_json::json!(route.thread_id)),
            (
                "attempt_id".to_string(),
                serde_json::json!(route.activation_id),
            ),
            (
                "tool_call_id".to_string(),
                serde_json::json!(queued_call_id),
            ),
            ("caused_by".to_string(), serde_json::json!(queued_call_id)),
            ("tool_name".to_string(), serde_json::json!("read")),
            ("tool_status".to_string(), serde_json::json!("success")),
            (
                "action_group_id".to_string(),
                serde_json::json!("group-result-first"),
            ),
            (
                "text".to_string(),
                serde_json::json!("[path=Cargo.toml]\ncontents"),
            ),
        ]),
    );
    store.append(queued_output.clone()).await.unwrap();

    let recovery = manager
        .reconcile_startup(
            crate::memory::WorkerCoordinationMode::ExclusiveProcess,
            store.as_ref(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(recovery.recovered_receipts.len(), 2);
    assert!(recovery.lost_receipts.is_empty());
    assert!(recovery.requeue_receipts.is_empty());
    let recovered = store.get_execution_job(&job.id).await.unwrap().unwrap();
    assert_eq!(recovered.status, ExecutionJobStatus::Succeeded);
    assert_eq!(
        recovered.result_event_id.as_deref(),
        Some(output.id.as_str())
    );
    let recovered_queued = store
        .get_execution_job(&queued_job.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered_queued.status, ExecutionJobStatus::Succeeded);
    assert_eq!(
        recovered_queued.result_event_id.as_deref(),
        Some(queued_output.id.as_str())
    );
}

#[tokio::test]
async fn background_completion_preserves_the_originating_causal_route() {
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let tool = exec_tool_for_tests(Arc::clone(&bus));
    let route = ToolCausalRoute {
        thread_id: "thread-causal-background".to_string(),
        activation_id: "work-causal-background".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-causal-background".to_string(),
        trigger_event_id: "trigger-causal-background".to_string(),
        trigger_sequence: 42,
    };
    let result = CURRENT_CAUSAL_ROUTE
        .scope(Some(route.clone()), async {
            let command = platform_test_shell_command(
                "sleep 1 && printf done",
                "Start-Sleep -Seconds 1; [Console]::Out.Write('done')",
            );
            tool.execute(
                &serde_json::json!({
                    "command": command,
                    "wait_ms": 10
                })
                .to_string(),
            )
            .await
        })
        .await
        .unwrap();
    let result: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["execution"], "background");

    let completion_deadline = if cfg!(windows) {
        tokio::time::Duration::from_secs(8)
    } else {
        tokio::time::Duration::from_secs(3)
    };
    let completion = tokio::time::timeout(completion_deadline, receiver.recv())
        .await
        .expect("background task must finish")
        .expect("completion event must be published");
    assert_eq!(completion.payload["activation_id"], route.activation_id);
    assert_eq!(completion.payload["root_turn_id"], route.root_turn_id);
    assert_eq!(
        completion.payload["trigger_event_id"],
        route.trigger_event_id
    );
    assert_eq!(completion.payload["trigger_sequence"], 42);
}

#[tokio::test]
async fn check_task_after_can_rearm_agent_chosen_checkpoints_without_killing_the_task() {
    let task_id = format!(
        "wait_rearm_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let now = chrono::Utc::now();
    get_tasks_map().insert(
        task_id.clone(),
        BackgroundTask {
            id: task_id.clone(),
            cmd_str: "long-running-test".to_string(),
            pgid: i32::MAX,
            session_id: "wait-rearm-session".to_string(),
            context_id: "wait-rearm-context".to_string(),
            initiating_principal_id: None,
            causal_route: None,
            keep_running: false,
            background_source: Some("test".to_string()),
            externally_managed_terminal: false,
            started_at: now,
            last_output_at: now,
            output_bytes: 8,
            output_tail: "working\n".to_string(),
            wake_generation: 0,
            next_wakeup_at: None,
            status: BackgroundTaskStatus::Running,
            effective_network: false,
            permission_request_available: true,
            secret_env: Vec::new(),
            sandbox_backend: "test".to_string(),
            sandbox_status: "enforced".to_string(),
            artifact_path: "test-artifact.log".to_string(),
            ended_at: None,
            exit_code: None,
        },
    );

    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let background_scheduler = Arc::new(
        BackgroundTaskScheduler::new(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timers),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    background_scheduler.register_timer_handler().unwrap();
    // This is a rearming/lifecycle contract, not an OS scheduling benchmark.
    // Drive the real persisted Timer claim and owner dispatch explicitly;
    // the independent engine test covers the background clock loop.

    store
        .ensure_agent(NewAgent {
            id: "wait-rearm-agent".to_string(),
            title: "Wait rearm agent".to_string(),
            root_context_id: "wait-rearm-context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "wait-rearm-context".to_string(),
            agent_id: "wait-rearm-agent".to_string(),
            title: "Wait rearm context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: "wait-rearm-session".to_string(),
            agent_id: "wait-rearm-agent".to_string(),
            context_id: "wait-rearm-context".to_string(),
            parent_session_id: None,
            title: "Wait rearm session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "wait-rearm-thread".to_string(),
            agent_id: "wait-rearm-agent".to_string(),
            context_id: "wait-rearm-context".to_string(),
            session_id: "wait-rearm-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "wait-rearm-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    if let Some(mut task) = get_tasks_map().get_mut(&task_id) {
        task.causal_route = Some(ToolCausalRoute {
            thread_id: "wait-rearm-thread".to_string(),
            activation_id: "wait-rearm-activation".to_string(),
            model_attempt_id: None,
            root_turn_id: "wait-rearm-root".to_string(),
            trigger_event_id: "wait-rearm-trigger".to_string(),
            trigger_sequence: 1,
        });
    }
    let check_tool = CheckTaskAfterTool::new(Arc::clone(&background_scheduler), 10);

    for generation in 1..=2 {
        let result: serde_json::Value = serde_json::from_str(
            &check_tool
                .execute(
                    &serde_json::json!({
                        "task_id": task_id,
                        "check_after_secs": 1
                    })
                    .to_string(),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(result["waiting"], true);
        assert_eq!(result["check_after_secs"], 1);

        let timer = store
            .get_runtime_timer(&background_wake_timer_id(&task_id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(timer.generation, generation);
        assert_eq!(timer.payload["check_after_secs"], 1);
        assert_eq!(
            get_tasks_map().get(&task_id).unwrap().next_wakeup_at,
            Some(timer.due_at)
        );
        let claim_token = format!("test-rearm-{generation}");
        let claimed = store
            .claim_due_runtime_timers(
                timer.due_at,
                &claim_token,
                timer.due_at + chrono::Duration::seconds(30),
                1,
            )
            .await
            .unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].id, timer.id);
        assert_eq!(claimed[0].generation, generation);
        // Advance this memory-only fixture's semantic clock to the due
        // checkpoint. The Store claim above uses its explicit clock input.
        get_tasks_map().get_mut(&task_id).unwrap().next_wakeup_at =
            Some(chrono::Utc::now() - chrono::Duration::seconds(1));
        assert_eq!(
            Arc::clone(&background_scheduler)
                .dispatch_timer(claimed[0].clone())
                .await
                .unwrap(),
            TimerDisposition::Complete
        );
        assert!(store
            .complete_runtime_timer(&timer.id, generation, &claim_token)
            .await
            .unwrap());
        let event = receiver.try_recv().unwrap();
        assert!(store
            .claim_due_runtime_timers(
                timer.due_at,
                &claim_token,
                timer.due_at + chrono::Duration::seconds(30),
                1,
            )
            .await
            .unwrap()
            .is_empty());
        assert!(receiver.try_recv().is_err());
        assert_eq!(event.payload["event"], "background_task_check_due");
        assert_eq!(event.payload["check_after_secs"], 1);
        assert!(event.payload["text"]
            .as_str()
            .unwrap()
            .contains("kill_task"));
        assert!(get_tasks_map()
            .get(&task_id)
            .is_some_and(|task| task.status == BackgroundTaskStatus::Running));
    }

    get_tasks_map().remove(&task_id);
}

#[tokio::test]
async fn restart_recovers_terminal_result_after_owner_thread_completed() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "runtime/background_wake".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let manager = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new_with_execution_jobs(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            timers,
            Arc::clone(&manager),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-terminal-owner-recovery",
            "exec-call-terminal-owner-recovery",
        )
        .unwrap(),
        activation_id: "activation-terminal-owner-recovery".to_string(),
        thread_id: "thread-terminal-owner-recovery".to_string(),
        agent_id: "agent-terminal-owner-recovery".to_string(),
        context_id: "context-terminal-owner-recovery".to_string(),
        session_id: "session-terminal-owner-recovery".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-terminal-owner-recovery".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-terminal-owner-recovery",
        "trigger-terminal-owner-recovery",
    )
    .await;
    let child_tool_call_id = format!("{}:background", parent.tool_call_id);
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_tool_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": "terminal-owner-recovery",
                "command": "completed-before-wake",
                "process_group_id": 454545,
                "artifact_path": "/tmp/terminal-owner-recovery.log",
                "started_at": chrono::Utc::now(),
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "terminal-owner-recovery-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "crashed-runtime",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    let owner = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    assert!(matches!(
        store
            .update_thread(
                &owner.id,
                owner.revision,
                None,
                Some(ThreadLifecycle::Completed),
                Some("turn completed before detached result"),
                None,
                None,
                None,
            )
            .await
            .unwrap(),
        ThreadMutation::Updated(_)
    ));
    let result_event = Event::new(
        format!("background_output_{}", job.id),
        "System-TaskMonitor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::json!({
            "context_id": job.context_id.clone(),
            "session_id": job.session_id.clone(),
            "activation_id": job.activation_id.clone(),
            "thread_id": job.thread_id.clone(),
            "tool_call_id": job.tool_call_id.clone(),
            "tool_name": job.tool_name.clone(),
            "task_id": job.id.clone(),
            "task_status": "succeeded",
            "process_status": "succeeded",
            "exit_code": 0,
            "text": ""
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    applied_background_job(
        manager
            .finish_with_event(
                &job.id,
                job.revision,
                job.claim_token.as_deref(),
                JobOutcome::Succeeded {
                    result_event_id: Some(result_event.id.clone()),
                    result_refs: Vec::new(),
                    exit_code: Some(0),
                },
                &result_event,
                false,
            )
            .await
            .unwrap(),
        "terminal result without wake",
    )
    .unwrap();

    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        scheduler
            .recover_terminal_background_outboxes()
            .await
            .unwrap(),
        0
    );
    let wake = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .expect("startup recovery must publish the persisted Session wake")
        .expect("wake receiver must remain open");
    assert_eq!(wake.payload["wake_kind"], "terminal_result");
    assert_eq!(wake.payload["result_event_id"], result_event.id);
    assert_eq!(wake.payload["source_thread_id"], parent.thread_id);
}

#[tokio::test]
async fn peer_runtime_can_deliver_background_checkpoint_without_live_process_handle() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let manager = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new_with_execution_jobs(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timers),
            Arc::clone(&manager),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-peer-checkpoint",
            "exec-call-peer-checkpoint",
        )
        .unwrap(),
        activation_id: "activation-peer-checkpoint".to_string(),
        thread_id: "thread-peer-checkpoint".to_string(),
        agent_id: "agent-peer-checkpoint".to_string(),
        context_id: "context-peer-checkpoint".to_string(),
        session_id: "session-peer-checkpoint".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-peer-checkpoint".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-peer-checkpoint",
        "trigger-peer-checkpoint",
    )
    .await;
    let child_tool_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_tool_call_id).unwrap();
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_tool_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": task_id,
                "command": "peer-owned-service",
                "process_group_id": 424242,
                "started_at": chrono::Utc::now(),
                "artifact_path": "/tmp/peer-owned-service.log",
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "peer-owned-background-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "peer-runtime",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: Some("/tmp/peer-owned-service.log"),
                },
            )
            .await
            .unwrap(),
        "side-effect boundary",
    )
    .unwrap();
    get_tasks_map().remove(&task_id);

    let registration = store
        .register_background_checkpoint(&job.id, 1, "peer-runtime-test")
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(1_050)).await;
    let timer = store
        .get_runtime_timer(&registration.timer_id)
        .await
        .unwrap()
        .expect("registered background wake timer must exist");
    assert_eq!(
        Arc::clone(&scheduler).dispatch_timer(timer).await.unwrap(),
        TimerDisposition::Complete
    );
    let checkpoint = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .expect("peer Runtime must deliver the durable checkpoint")
        .expect("checkpoint channel must remain open");
    assert_eq!(checkpoint.payload["event"], "background_task_check_due");
    assert_eq!(checkpoint.payload["task_status"], "running");
    assert_eq!(checkpoint.payload["live_owner"], false);
    assert_eq!(checkpoint.payload["thread_id"], parent.thread_id);
    assert_eq!(checkpoint.payload["activation_id"], parent.activation_id);
    assert!(store
        .get_execution_job(&job.id)
        .await
        .unwrap()
        .unwrap()
        .checkpoint_due_at
        .is_none());
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|signal| signal.event_id == checkpoint.id)
            .count(),
        1
    );
}

/// Regression for the check-task-wake bug (Mind frames
/// check-task-wake-audit-v1 / check-task-wake-fix-design-v1).
///
/// Normal usage arms a background checkpoint and then ends the turn with
/// a terminal reply, which completes the owning Execution Thread. When
/// the checkpoint timer later becomes due, the dispatch path must not
/// silently discard it just because the owning Thread is terminal; the
/// checkpoint must escalate to the owning Session as a fresh wake.
///
/// This test pins the desired contract: it fails while the suppression
/// bug exists (no Event is ever dispatched, so the receive times out)
/// and passes once Thread -> Session escalation is implemented.
#[tokio::test]
async fn terminal_thread_background_checkpoint_escalates_to_session() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "runtime/background_wake".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let manager = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new_with_execution_jobs(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timers),
            Arc::clone(&manager),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-terminal-escalation",
            "exec-call-terminal-escalation",
        )
        .unwrap(),
        activation_id: "activation-terminal-escalation".to_string(),
        thread_id: "thread-terminal-escalation".to_string(),
        agent_id: "agent-terminal-escalation".to_string(),
        context_id: "context-terminal-escalation".to_string(),
        session_id: "session-terminal-escalation".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-terminal-escalation".to_string(),
    };
    seed_test_execution_route(
        &store,
        &parent,
        "root-terminal-escalation",
        "trigger-terminal-escalation",
    )
    .await;

    // The owning Thread completes after the background work was
    // launched. This is the exact production shape of the bug: the turn
    // ends with a terminal reply while the task checkpoint is still
    // armed.
    let owning_thread = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    store
        .update_thread(
            &parent.thread_id,
            owning_thread.revision,
            None,
            Some(crate::memory::ThreadLifecycle::Completed),
            Some("turn ended while the background task kept running"),
            None,
            None,
            None,
        )
        .await
        .unwrap();

    let child_tool_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_tool_call_id).unwrap();
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_tool_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": task_id,
                "command": "terminal-escalation-service",
                "process_group_id": 434343,
                "started_at": chrono::Utc::now(),
                "artifact_path": "/tmp/terminal-escalation-service.log",
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "terminal-escalation-background-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "owner-runtime",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: Some("/tmp/terminal-escalation-service.log"),
                },
            )
            .await
            .unwrap(),
        "side-effect boundary",
    )
    .unwrap();
    get_tasks_map().remove(&task_id);

    // Arm the checkpoint through the durable composite Job+Timer
    // registration: ExecutionJob.checkpoint_generation/checkpoint_due_at
    // and the physical runtime_timers row commit in one transaction.
    let registration = store
        .register_background_checkpoint(&job.id, 1, "terminal-escalation-regression")
        .await
        .unwrap();
    let timer = store
        .get_runtime_timer(&registration.timer_id)
        .await
        .unwrap()
        .expect("registered background wake timer must exist");
    tokio::time::sleep(std::time::Duration::from_millis(1_050)).await;
    assert_eq!(
        Arc::clone(&scheduler).dispatch_timer(timer).await.unwrap(),
        TimerDisposition::Complete
    );

    // Desired contract: the due checkpoint escalates to the owning
    // Session as a fresh Runtime Wake DialogueTurn instead of being
    // discarded by the terminal-owning-Thread branch.
    let checkpoint = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .expect(
            "a due background checkpoint must not be silently discarded when its owning Thread is terminal; it must escalate to the owning Session (check-task-wake-fix-design-v1)",
        )
        .expect("checkpoint channel must remain open");
    assert_eq!(checkpoint.topic, "runtime/background_wake");
    assert_eq!(checkpoint.payload["event"], "background_task_check_due");
    assert_eq!(checkpoint.payload["task_status"], "running");
    assert_eq!(checkpoint.payload["execution_job_id"], job.id);
    assert_eq!(checkpoint.payload["session_id"], parent.session_id);
    assert_eq!(checkpoint.payload["context_id"], parent.context_id);
    assert_eq!(checkpoint.payload["source_thread_id"], parent.thread_id);
    assert_eq!(checkpoint.payload["wake_policy"], "session_fallback");
    assert!(checkpoint.payload.get("thread_id").is_none());
    assert!(checkpoint.payload.get("activation_id").is_none());
    assert!(checkpoint.payload.get("root_turn_id").is_none());
    assert!(store
        .get_execution_job(&job.id)
        .await
        .unwrap()
        .unwrap()
        .checkpoint_due_at
        .is_none());
    // The wake Event becomes its own DialogueTurn root with exactly one
    // pending Signal; the terminal Thread survives only as provenance.
    let wake_signal_count = store
        .list_context_thread_signals(&parent.context_id, None)
        .await
        .unwrap()
        .into_iter()
        .filter(|signal| signal.event_id == checkpoint.id)
        .count();
    assert_eq!(wake_signal_count, 1);

    // Escalation must never revive the completed owning Thread.
    let owning_after = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    assert_eq!(owning_after.lifecycle.as_str(), "completed");
}

#[tokio::test]
async fn terminal_supervisor_owned_child_checkpoint_is_not_session_escalated() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    {
        let sender = sender.clone();
        bus.subscribe(
            "chat/tool_output".to_string(),
            Arc::new(move |event| {
                let sender = sender.clone();
                Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
            }),
        );
    }
    bus.subscribe(
        "runtime/background_wake".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let manager = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new_with_execution_jobs(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timers),
            Arc::clone(&manager),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    let parent = ToolExecutionJobContext {
        parent_job_id: deterministic_job_id(
            "activation-attached-checkpoint",
            "exec-call-attached-checkpoint",
        )
        .unwrap(),
        activation_id: "activation-attached-checkpoint".to_string(),
        thread_id: "thread-attached-checkpoint".to_string(),
        agent_id: "agent-attached-checkpoint".to_string(),
        context_id: "context-attached-checkpoint".to_string(),
        session_id: "session-attached-checkpoint".to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "exec-call-attached-checkpoint".to_string(),
    };
    seed_test_execution_route_with(
        &store,
        &parent,
        "root-attached-checkpoint",
        "trigger-attached-checkpoint",
        ThreadSupervision::attached("thread-attached-supervisor", 1, "eval-attached-checkpoint"),
    )
    .await;

    let owning_thread = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    assert_eq!(
        owning_thread.supervision.supervisor_kind,
        ThreadSupervisorKind::Thread
    );
    store
        .update_thread(
            &parent.thread_id,
            owning_thread.revision,
            None,
            Some(crate::memory::ThreadLifecycle::Completed),
            Some("attached child completed while the background task kept running"),
            None,
            None,
            None,
        )
        .await
        .unwrap();

    let child_tool_call_id = format!("{}:background", parent.tool_call_id);
    let task_id = deterministic_job_id(&parent.activation_id, &child_tool_call_id).unwrap();
    let mut job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: child_tool_call_id,
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "kind": "background_exec",
                "task_id": task_id,
                "command": "attached-checkpoint-service",
                "process_group_id": 454545,
                "started_at": chrono::Utc::now(),
                "artifact_path": "/tmp/attached-checkpoint-service.log",
                "effective_boundary": {}
            }),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let claim_token = "attached-checkpoint-background-claim";
    job = applied_background_job(
        manager
            .claim(
                &job.id,
                job.revision,
                JobClaim {
                    worker_id: "owner-runtime",
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "claim",
    )
    .unwrap();
    applied_background_job(
        manager
            .heartbeat(
                &job.id,
                job.revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: Some("/tmp/attached-checkpoint-service.log"),
                },
            )
            .await
            .unwrap(),
        "side-effect boundary",
    )
    .unwrap();
    get_tasks_map().remove(&task_id);

    let registration = store
        .register_background_checkpoint(&job.id, 1, "attached-checkpoint-regression")
        .await
        .unwrap();
    let timer = store
        .get_runtime_timer(&registration.timer_id)
        .await
        .unwrap()
        .expect("registered background wake timer must exist");
    tokio::time::sleep(std::time::Duration::from_millis(1_050)).await;
    assert_eq!(
        Arc::clone(&scheduler).dispatch_timer(timer).await.unwrap(),
        TimerDisposition::Complete
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), receiver.recv())
            .await
            .is_err(),
        "a terminal supervisor-owned attached child must not Session-escalate a due checkpoint"
    );
    assert_eq!(
        store
            .list_context_thread_signals(&parent.context_id, None)
            .await
            .unwrap()
            .len(),
        0,
        "suppressed attached-child checkpoints must not create a DialogueTurn"
    );
    let owning_after = store.get_thread(&parent.thread_id).await.unwrap().unwrap();
    assert_eq!(owning_after.lifecycle.as_str(), "completed");
    let job_after = store.get_execution_job(&job.id).await.unwrap().unwrap();
    assert!(job_after.checkpoint_due_at.is_none());
    let audit_id = format!(
        "background_wake_audit_{}_g{}",
        job.id, registration.checkpoint_generation
    );
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(audit_id),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1,
        "suppressed attached-child checkpoint must retain a durable reason"
    );
}

#[tokio::test]
async fn persisted_background_wake_orphan_is_absorbed_after_runtime_restart() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let task_id = format!(
        "background-orphan-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let timer_id = background_wake_timer_id(&task_id);
    store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: timer_id.clone(),
            generation: 1,
            kind: RuntimeTimerKind::BackgroundWake,
            owner_id: task_id.clone(),
            due_at: chrono::Utc::now(),
            payload: serde_json::json!({
                "task_id": task_id,
                "generation": 1,
                "wait_secs": 1,
                "wake_source": "restart_fixture",
            }),
        })
        .await
        .unwrap();
    let persisted = store.get_runtime_timer(&timer_id).await.unwrap().unwrap();
    assert_eq!(persisted.kind, RuntimeTimerKind::BackgroundWake);
    assert_eq!(persisted.generation, 1);
    assert_eq!(persisted.payload["generation"], 1);
    assert_eq!(persisted.status, crate::memory::RuntimeTimerStatus::Pending);

    // ExecutionJob is not durable in this phase. A real process restart
    // therefore loses the live process owner; its persisted checkpoint
    // must be consumed without inventing a task result.
    let recovered_bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    recovered_bus.subscribe(
        "chat/tool_output".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let recovered_timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let recovered_scheduler = Arc::new(BackgroundTaskScheduler::new(
        recovered_bus,
        Arc::clone(&store) as Arc<dyn EventStore>,
        Arc::clone(&recovered_timers),
    ));
    recovered_scheduler.register_timer_handler().unwrap();
    recovered_timers.start();
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if store
                .get_runtime_timer(&timer_id)
                .await
                .unwrap()
                .is_some_and(|timer| timer.status == crate::memory::RuntimeTimerStatus::Fired)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), receiver.recv())
            .await
            .is_err(),
        "丢失物理进程所有权后不得伪造 background wake observation"
    );
}

#[tokio::test]
async fn test_kill_task_pgid_cleanup() {
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let exec_tool = exec_tool_for_tests(Arc::clone(&bus));
    let kill_tool = KillTaskTool::without_scheduler();

    let command = platform_test_shell_command("sleep 100", "Start-Sleep -Seconds 100");
    let exec_args = serde_json::json!({
        "command": command,
        "wait_ms": 1000
    });

    let res = exec_tool.execute(&exec_args.to_string()).await.unwrap();
    let result: serde_json::Value = serde_json::from_str(&res).unwrap();
    let task_id = result["task_id"].as_str().unwrap();

    let tasks = get_tasks_map();
    assert!(tasks.contains_key(task_id));

    let status: serde_json::Value = serde_json::from_str(
        &TaskStatusTool::without_scheduler()
            .execute(&serde_json::json!({ "task_id": task_id }).to_string())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(status["task"]["status"], "running");
    assert_eq!(
        status["task"]["effective_boundary"]["network_enabled"],
        true
    );

    let listed: serde_json::Value = serde_json::from_str(
        &ListTasksTool::without_scheduler()
            .execute(&serde_json::json!({}).to_string())
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(listed["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|task| task["task_id"] == task_id));

    let (background_scheduler, _database, _store) =
        start_test_background_scheduler(Arc::clone(&bus)).await;
    let check_tool = CheckTaskAfterTool::new(background_scheduler, 300);
    let waiting: serde_json::Value = serde_json::from_str(
        &check_tool
            .execute(&serde_json::json!({ "task_id": task_id, "check_after_secs": 30 }).to_string())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(waiting["waiting"], true);
    assert_eq!(waiting["check_after_secs"], 30);
    assert!(waiting["check_at"].is_string());
    assert!(waiting["next_action"].as_str().unwrap().contains("reply"));

    let kill_args = serde_json::json!({
        "task_id": task_id
    });
    let kill_res = kill_tool.execute(&kill_args.to_string()).await.unwrap();
    let kill_result: serde_json::Value = serde_json::from_str(&kill_res).unwrap();
    assert_eq!(kill_result["killed"], true);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if tasks
                .get(task_id)
                .is_some_and(|task| task.status == BackgroundTaskStatus::Killed)
            {
                break;
            }
            tokio::time::sleep(tokio::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        let status = tasks.get(task_id).map(|task| task.status);
        panic!("managed process exit did not converge to Killed; status={status:?}")
    });
    tasks.remove(task_id);
}

#[test]
fn test_execution_buffer_keeps_bounded_utf8_tail() {
    let archive_file = NamedTempFile::new().unwrap();
    let archive_path = archive_file.path().to_string_lossy().to_string();
    let buffer = Arc::new(ExecutionBuffer {
        output: std::sync::Mutex::new(String::new()),
        archive: std::sync::Mutex::new(std::fs::File::create(&archive_path).unwrap()),
        event_pending: std::sync::Mutex::new(String::new()),
        archive_path: archive_path.clone(),
        truncated: AtomicBool::new(false),
        event_flush_scheduled: AtomicBool::new(false),
        max_bytes: 5,
        event_coalesce_ms: 10,
        max_event_chars: 128,
        injected_secret_values: Vec::new(),
        task_id: "buffer_test".to_string(),
        bus: Arc::new(crate::event::InMemoryEventBus::new()),
        session_id: "session_test".to_string(),
        context_id: "context_test".to_string(),
        initiating_principal_id: None,
        causal_route: None,
    });

    buffer.append("你好world", false);
    let output = buffer.get_all();
    assert!(output.contains("complete raw output"));
    assert!(output.ends_with("world"));
    assert_eq!(std::fs::read_to_string(archive_path).unwrap(), "你好world");
}

#[tokio::test]
async fn execution_buffer_coalesces_bursty_output_events_without_losing_archive() {
    let archive_file = NamedTempFile::new().unwrap();
    let archive_path = archive_file.path().to_string_lossy().to_string();
    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    bus.subscribe(
        "task/output/buffer_coalesce".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let buffer = Arc::new(ExecutionBuffer {
        output: std::sync::Mutex::new(String::new()),
        archive: std::sync::Mutex::new(std::fs::File::create(&archive_path).unwrap()),
        event_pending: std::sync::Mutex::new(String::new()),
        archive_path: archive_path.clone(),
        truncated: AtomicBool::new(false),
        event_flush_scheduled: AtomicBool::new(false),
        max_bytes: 1024,
        event_coalesce_ms: 20,
        max_event_chars: 128,
        injected_secret_values: Vec::new(),
        task_id: "buffer_coalesce".to_string(),
        bus,
        session_id: "session_test".to_string(),
        context_id: "context_test".to_string(),
        initiating_principal_id: None,
        causal_route: None,
    });

    buffer.append("first\n", true);
    buffer.append("second\n", true);
    let event = tokio::time::timeout(tokio::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["coalesced_chars"], 13);
    assert_eq!(event.payload["text"], "first\nsecond\n");
    tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;
    assert!(receiver.try_recv().is_err());
    assert_eq!(
        std::fs::read_to_string(archive_path).unwrap(),
        "first\nsecond\n"
    );
}
