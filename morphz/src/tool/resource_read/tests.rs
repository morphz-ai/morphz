use super::*;
use crate::tool::{ReadFileTool, Tool};
use std::io::Write as _;
use std::sync::Arc;

fn tool(dir: &Path) -> ReadFileTool {
    ReadFileTool::new(Arc::new(crate::permission::PermissionConfig {
        workspace_root: dir.to_string_lossy().into_owned(),
        ..Default::default()
    }))
}

async fn observation(tool: &ReadFileTool, input: Value) -> Value {
    let result = tool
        .execute_result(&input.to_string())
        .await
        .unwrap_or_else(|error| panic!("{input}: {error}"));
    serde_json::from_str(&result.text).unwrap()
}

#[tokio::test]
async fn native_read_help_accepts_only_the_standalone_flag() {
    use crate::tool::ToolExecutionClass::{LogicalInline, PhysicalJob};
    let reader = ReadFileTool::default();
    let args = r#"{"help":true}"#;
    assert_eq!(reader.execution_class_for_arguments(args), LogicalInline);
    assert!(reader.approval_requirement(args).unwrap().is_none());
    let result = reader.execute_result(args).await.unwrap();
    assert_eq!(result.text, help::USAGE);
    assert!(result.text.len() < 3_000);
    assert!(result.text.contains("at most 10 seconds"));
    assert!(result.model_attachments.is_empty());
    for invalid in [
        r#"{"help":false}"#,
        r#"{"help":"true"}"#,
        r#"{"help":true,"help":true}"#,
        r#"{"help":true,"target":null}"#,
        r#"{"help":true,"target":"target-default"}"#,
        r#"{"help":true,"path":"report.pdf"}"#,
        r#"{"help":true,"url":"https://example.com/"}"#,
        r#"{"help":true,"uri":"morphz://attachment/event/aid"}"#,
        r#"{"help":true,"select":{}}"#,
    ] {
        assert_eq!(reader.execution_class_for_arguments(invalid), PhysicalJob);
        assert!(reader.execute_result(invalid).await.is_err(), "{invalid}");
    }
    assert_eq!(
        reader.execution_class_for_arguments(r#"{"path":"paper.pdf"}"#),
        PhysicalJob
    );
}

pub(crate) fn pdf_fixture() -> Vec<u8> {
    let mut out = b"%PDF-1.4\n".to_vec();
    let streams = [
        "BT /F1 24 Tf 35 85 Td (Only the first page) Tj ET",
        "BT /F1 24 Tf 35 85 Td (Second page evidence) Tj ET",
    ];
    let mut objects=vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 280 120] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 280 120] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ];
    for text in streams {
        objects.push(format!(
            "<< /Length {} >>\nstream\n{text}\nendstream",
            text.len()
        ));
    }
    let mut offsets = vec![];
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        writeln!(out, "{} 0 obj\n{object}\nendobj", index + 1).unwrap();
    }
    let table = out.len();
    writeln!(out, "xref\n0 {}\n0000000000 65535 f ", offsets.len() + 1).unwrap();
    for offset in offsets {
        writeln!(out, "{offset:010} 00000 n ").unwrap();
    }
    writeln!(
        out,
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{table}\n%%EOF",
        objects.len() + 1
    )
    .unwrap();
    out
}

fn zip_file(path: &Path, members: &[(&str, &str)]) {
    let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
    for (name, text) in members {
        zip.start_file(
            *name,
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
}

#[tokio::test]
async fn large_utf8_and_binary_reads_seek_without_whole_file_digest_and_reject_old_version() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("sparse.txt");
    let mut file = std::fs::File::create(&path).unwrap();
    use std::io::{Seek, SeekFrom};
    file.set_len(4 * 1024 * 1024 * 1024).unwrap();
    file.write_all("你好世界abc\n".as_bytes()).unwrap();
    file.seek(SeekFrom::End(-8)).unwrap();
    file.write_all(b"lasttail").unwrap();
    let tool = tool(root.path());
    let first = observation(
        &tool,
        json!({"path":"sparse.txt","view":"bytes","select":{"limit":2}}),
    )
    .await;
    assert_eq!(first["content"]["hex"], "e4bd");
    let mut tail = first["next"].clone();
    tail["select"] = json!({"byte_offset":4_u64*1024*1024*1024-8,"limit":8});
    let end = observation(&tool, tail).await;
    assert_eq!(end["content"]["hex"], "6c6173747461696c");
    assert_eq!(end["complete"], true);
    let text = root.path().join("long.txt");
    std::fs::write(&text, "小🦀".repeat(250_000)).unwrap();
    let first = observation(&tool, json!({"path":"long.txt","limit":3})).await;
    assert_eq!(first["content"]["text"], "小🦀小");
    let second = observation(&tool, first["next"].clone()).await;
    assert_eq!(second["content"]["text"], "🦀小🦀");
    std::fs::write(&text, "改").unwrap();
    assert!(tool
        .execute_result(&first["next"].to_string())
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_VERSION_CHANGED"));
}

#[tokio::test]
async fn structured_read_budget_keeps_escaped_text_and_byte_continuations_intact() {
    let root = tempfile::tempdir().unwrap();
    let reader = tool(root.path());
    let body = "文🦀\"\\\t\n".repeat(65_536);
    std::fs::write(root.path().join("big.txt"), &body).unwrap();
    let mut request = json!({"path":"big.txt", "view":"text"});
    let mut consumed = 0;
    for budget in [1_024, 4_096, 32_768] {
        let receipt = crate::tool::CURRENT_RESULT_CHARS
            .scope(Some(budget), reader.execute_result(&request.to_string()))
            .await
            .unwrap();
        assert!(receipt.text.chars().count() <= budget);
        let page: Value = serde_json::from_str(&receipt.text).unwrap();
        let part = page["content"]["text"].as_str().unwrap();
        assert!(!part.is_empty() && body[consumed..].starts_with(part));
        assert_eq!(page["content"]["start_byte"], consumed);
        consumed += part.len();
        request = page["next"].clone();
        assert_eq!(request["select"]["byte_offset"], consumed);
        assert!(request["select"].get("limit").is_none());
    }
    // Never expose a valid-looking page with a missing or broken next cursor.
    assert!(crate::tool::CURRENT_RESULT_CHARS
        .scope(Some(10), reader.execute_result(&request.to_string()))
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_OUTPUT_LIMIT"));
}

#[tokio::test]
async fn directory_recursive_selection_is_bound_to_cursor_and_references_are_readable() {
    let root = tempfile::tempdir().unwrap();
    let tool = tool(root.path());
    for path in ["src", "src/.inner", ".hidden"] {
        std::fs::create_dir(root.path().join(path)).unwrap();
    }
    for path in [
        "src/lib.rs",
        "test.rs",
        "src/.inner/skipped.rs",
        ".hidden/skipped.rs",
        "test.md",
    ] {
        std::fs::write(root.path().join(path), "readable").unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.path().join("src"), root.path().join("shortcut")).unwrap();
    let mut page = observation(
        &tool,
        json!({"path":".","select":{"recursive":true,"glob":"**/*.rs","limit":1}}),
    )
    .await;
    let mut wrong = page["next"].clone();
    wrong["select"]["include_hidden"] = json!(true);
    assert!(tool
        .execute_result(&wrong.to_string())
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_STALE_CURSOR"));
    let mut paths = Vec::new();
    for _ in 0..5 {
        for entry in page["content"]["entries"].as_array().unwrap() {
            paths.push(entry["path"].as_str().unwrap().to_owned());
            assert_eq!(entry["bytes"], 8);
            let text = tool
                .execute(&json!({"ref":entry["ref"],"view":"text"}).to_string())
                .await
                .unwrap();
            assert!(text.contains("readable"));
        }
        if page["complete"] == true {
            break;
        }
        page = observation(&tool, page["next"].clone()).await;
    }
    paths.sort();
    assert_eq!(paths, ["src/lib.rs", "test.rs"]);
    let all = observation(&tool, json!({"path":".","select":{"recursive":true,"include_hidden":true,"include_directories":true}})).await;
    assert!(all["content"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["kind"] == "directory" && x["path"] == ".hidden"));
    assert!(all.to_string().contains("src/.inner/skipped.rs"));
}

#[tokio::test]
async fn directory_cursor_uses_one_handle_filters_protected_children_and_is_principal_bound() {
    let root = tempfile::tempdir().unwrap();
    for i in 0..300 {
        std::fs::write(
            root.path().join(format!("file-{i:03}")),
            b"never read contents",
        )
        .unwrap();
    }
    let hidden = root.path().join("hidden.txt");
    std::fs::write(&hidden, b"protected").unwrap();
    let tool = ReadFileTool::new(Arc::new(crate::permission::PermissionConfig {
        workspace_root: root.path().to_string_lossy().into_owned(),
        protected_paths: vec![hidden.to_string_lossy().into_owned()],
        ..Default::default()
    }));
    let first = observation(
        &tool,
        json!({"path":".","view":"entries","select":{"limit":5}}),
    )
    .await;
    assert_eq!(first["content"]["entries"].as_array().unwrap().len(), 5);
    assert!(!first.to_string().contains("never read contents"));
    let wrong = crate::tool::CURRENT_PRINCIPAL_ID
        .scope(
            Some("another-reader".into()),
            tool.execute_result(&first["next"].to_string()),
        )
        .await
        .unwrap_err();
    assert!(wrong.to_string().contains("READ_STALE_CURSOR"));
    let mut page = first;
    let mut names = std::collections::BTreeSet::new();
    for _ in 0..65 {
        for entry in page["content"]["entries"].as_array().unwrap() {
            assert!(names.insert(entry["name"].as_str().unwrap().to_owned()));
        }
        if page["complete"] == true {
            break;
        }
        page = observation(&tool, page["next"].clone()).await;
    }
    assert_eq!(names.len(), 300);
    assert!(!names.contains("hidden.txt"));
    let old = observation(&tool, json!({"path":".","select":{"limit":2}})).await;
    std::fs::write(root.path().join("new-entry"), b"changed").unwrap();
    assert!(tool
        .execute_result(&old["next"].to_string())
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_VERSION_CHANGED"));
}

#[tokio::test]
async fn office_table_json_and_archive_views_are_structured_and_do_not_open_embedded_links() {
    let root = tempfile::tempdir().unwrap();
    let tool = tool(root.path());
    std::fs::write(
        root.path().join("table.csv"),
        "name,number,note\r\n张三,9,\"two\r\nlines\"\r\n李四,10,\"a,b\"\r\n",
    )
    .unwrap();
    let rows = observation(
        &tool,
        json!({"path":"table.csv","view":"rows","select":{"columns":[1,3],"limit":2}}),
    )
    .await;
    assert_eq!(
        rows["content"]["rows"][1]["values"],
        json!(["张三", "9", "two\r\nlines"])
    );
    let rest = observation(&tool, rows["next"].clone()).await;
    assert_eq!(
        rest["content"]["rows"][0]["values"],
        json!(["李四", "10", "a,b"])
    );
    std::fs::write(
        root.path().join("object.json"),
        br#"{"x/y":{"literal~":42}}"#,
    )
    .unwrap();
    let field = observation(
        &tool,
        json!({"path":"object.json","view":"json","select":{"pointer":"/x~1y/literal~0"}}),
    )
    .await;
    assert_eq!(field["content"]["text"], "42");
    zip_file(&root.path().join("report.docx"),&[("word/document.xml",
        "<w:document xmlns:w='urn:w'><w:body><w:p><w:r><w:t>A &amp; B</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>")]);
    let first = observation(&tool, json!({"path":"report.docx","select":{"limit":1}})).await;
    assert_eq!(first["content"]["paragraphs"], json!(["A & B"]));
    let second = observation(&tool, first["next"].clone()).await;
    assert_eq!(second["content"]["paragraphs"], json!(["Second paragraph"]));
    zip_file(&root.path().join("presentation.pptx"),&[
        ("ppt/presentation.xml","<p:presentation xmlns:p='urn:p' xmlns:r='urn:r'><p:sldIdLst><p:sldId r:id='s2'/><p:sldId r:id='s1'/></p:sldIdLst></p:presentation>"),
        ("ppt/_rels/presentation.xml.rels","<Relationships><Relationship Id='s1' Target='slides/slide1.xml'/><Relationship Id='s2' Target='slides/slide2.xml'/></Relationships>"),
        ("ppt/slides/slide1.xml","<a:p xmlns:a='urn:a'><a:r><a:t>Disk order one</a:t></a:r></a:p>"),
        ("ppt/slides/slide2.xml","<a:p xmlns:a='urn:a'><a:r><a:t>Presentation order one</a:t></a:r></a:p>"),
    ]);
    let slide = observation(
        &tool,
        json!({"path":"presentation.pptx","view":"text","select":{"page":1}}),
    )
    .await;
    assert_eq!(
        slide["content"]["paragraphs"],
        json!(["Presentation order one"])
    );
    zip_file(&root.path().join("sheet.xlsx"),&[
        ("xl/workbook.xml","<workbook xmlns:r='urn:r'><sheets><sheet name='Data' r:id='s1'/></sheets></workbook>"),
        ("xl/_rels/workbook.xml.rels","<Relationships><Relationship Id='s1' Target='worksheets/sheet1.xml'/></Relationships>"),
        ("xl/sharedStrings.xml","<sst><si><t>城市</t></si></sst>"),
        ("xl/worksheets/sheet1.xml","<worksheet><sheetData><row r='1'><c r='B1' t='s'><v>0</v></c><c r='D1'><f>DONOTEXECUTE()</f><v>27</v></c></row><row r='10'><c r='B10' t='b'><v>1</v></c></row></sheetData></worksheet>"),
    ]);
    let sheet=observation(&tool,json!({"path":"sheet.xlsx","view":"rows","select":{"sheet":"Data","columns":[2,4],"limit":1}})).await;
    assert_eq!(
        sheet["content"]["rows"][0]["values"],
        json!(["城市", null, 27])
    );
    assert_eq!(sheet["content"]["formulas_evaluated"], false);
    let next = observation(&tool, sheet["next"].clone()).await;
    assert_eq!(
        next["content"]["rows"][0],
        json!({"row":10,"values":[true]})
    );
    zip_file(
        &root.path().join("bundle.zip"),
        &[
            ("../outside.txt", "never open"),
            ("folder/info.txt", "archive evidence"),
        ],
    );
    let archive = observation(&tool, json!({"path":"bundle.zip"})).await;
    assert_eq!(archive["content"]["entries"].as_array().unwrap().len(), 1);
    let content = observation(&tool, archive["content"]["entries"][0]["request"].clone()).await;
    assert_eq!(content["content"]["text"], "archive evidence");
    let member = observation(
        &tool,
        json!({
            "path":"bundle.zip","view":"entries","select":{"entry":"folder/info.txt","limit":7}
        }),
    )
    .await;
    assert_eq!(member["content"]["text"], "archive");
    assert_eq!(member["complete"], false);
    let next = observation(&tool, member["next"].clone()).await;
    assert_eq!(next["content"]["text"], " eviden");
    let last = observation(&tool, next["next"].clone()).await;
    assert_eq!(last["content"]["text"], "ce");
    assert_eq!(last["complete"], true);
    assert!(last["next"].is_null());
    assert!(!root.path().join("outside.txt").exists());
}

#[tokio::test]
async fn read_regression_file_selectors_are_not_lost_on_structured_files() {
    let root = tempfile::tempdir().unwrap();
    let reader = tool(root.path());
    let bytes = b"one,1\ntwo,2\n";
    std::fs::write(root.path().join("table.csv"), bytes).unwrap();
    let stale = json!({"path":"table.csv", "expected_sha256":"0".repeat(64)});
    assert!(reader.execute_result(&stale.to_string()).await.is_err());
    let lines = json!({"path":"table.csv","start_line":2,"expected_sha256":digest(bytes)});
    let result = reader.execute_result(&lines.to_string()).await.unwrap();
    assert!(result.text.contains("two,2") && !result.text.contains("one,1"));
    std::fs::write(root.path().join("note.txt"), b"abcdef").unwrap();
    for args in [
        json!({"path":"note.txt","offset":1,"limit":2}),
        json!({"path":"note.txt","select":{"limit":2}}),
    ] {
        let text = reader
            .execute_result(&args.to_string())
            .await
            .unwrap()
            .text
            .clone();
        assert!(!text.contains("def"));
    }
    let attachment =
        json!({"path":"morphz://attachment/event/test","expected_sha256":"0".repeat(64)});
    let args = crate::tool::parse_file_read_args(&attachment.to_string()).unwrap();
    assert!(crate::tool::format_read_bytes_result(
        &args,
        "table.csv",
        bytes.to_vec(),
        4096,
        None,
        Decoders::default(),
    )
    .await
    .is_err());
}

#[tokio::test]
async fn read_regression_csv_next_can_continue_past_the_initial_seek_limit() {
    let root = tempfile::tempdir().unwrap();
    let reader = tool(root.path());
    let mut data = "a\n".repeat(250_000);
    data.push_str("b\nc\n");
    std::fs::write(root.path().join("large.csv"), data).unwrap();
    let first = observation(
        &reader,
        json!({"path":"large.csv", "view":"rows",
        "select":{"offset":250000,"limit":1}}),
    )
    .await;
    assert_eq!(first["content"]["rows"][0]["values"], json!(["b"]));
    let second = observation(&reader, first["next"].clone()).await;
    assert_eq!(
        second["content"]["rows"][0],
        json!({"row":250002,"values":["c"]})
    );
    assert_eq!(second["complete"], true);
}

#[tokio::test]
async fn read_regression_sheet_implicit_coordinates_and_empty_rows() {
    let root = tempfile::tempdir().unwrap();
    let reader = tool(root.path());
    zip_file(&root.path().join("sheet.xlsx"), &[
        ("xl/workbook.xml","<workbook xmlns:r='urn:r'><sheets><sheet name='Data' r:id='s1'/></sheets></workbook>"),
        ("xl/_rels/workbook.xml.rels","<Relationships><Relationship Id='s1' Target='worksheets/sheet1.xml'/></Relationships>"),
        ("xl/worksheets/sheet1.xml","<worksheet><sheetData><row r='3'/><row><c/><c><v>9</v></c><c r='D4' t='b'><v>1</v></c><c><v>2</v></c></row></sheetData></worksheet>"),
    ]);
    let sheet = observation(
        &reader,
        json!({"path":"sheet.xlsx","view":"rows","select":{"offset":3}}),
    )
    .await;
    assert_eq!(
        sheet["content"]["rows"],
        json!([{"row":4,"values":[null,9,null,true,2]}])
    );
}

#[tokio::test]
async fn large_csv_continuation_reads_only_the_next_record_window() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("large.csv");
    let mut file = std::io::BufWriter::new(std::fs::File::create(&path).unwrap());
    file.write_all(b"first,1\r\nsecond,2\r\nthird,3\r\nfourth,4\r\n")
        .unwrap();
    // Use actual CSV beyond the general decoder's 32 MiB budget. Sparse
    // holes would put NULs in the probe and test binary detection instead.
    let records = b"remaining,42\r\n".repeat(4096);
    for _ in 0..(INPUT_BUDGET / records.len() + 1) {
        file.write_all(&records).unwrap();
    }
    file.flush().unwrap();
    assert!(path.metadata().unwrap().len() > INPUT_BUDGET as u64);
    let tool = tool(root.path());
    let first = observation(
        &tool,
        json!({"path":"large.csv","view":"rows","select":{"limit":1}}),
    )
    .await;
    assert_eq!(first["content"]["rows"][0]["values"], json!(["first", "1"]));
    // The CSV parser stops after CR; on resume the following LF is skipped.
    assert_eq!(first["next"]["select"]["byte_offset"], 8);
    let second = observation(&tool, first["next"].clone()).await;
    assert_eq!(
        second["content"]["rows"][0]["values"],
        json!(["second", "2"])
    );
    assert_eq!(second["content"]["rows"][0]["row"], 2);
}

pub(crate) struct TestDictionaryDecoder;

impl ReadDecoder for TestDictionaryDecoder {
    fn extension(&self) -> &str {
        "mzdct"
    }

    fn views(&self) -> &[ReadView] {
        &[ReadView::Rows]
    }

    fn decode(&self, input: DecodeInput<'_>) -> Result<DecodePage, ReadError> {
        input.select.only(&["offset"])?;
        let payload = input
            .bytes
            .strip_prefix(b"DICT\x00")
            .ok_or("invalid dictionary")?;
        let text = std::str::from_utf8(payload)?;
        let offset = input.select.offset.unwrap_or(0);
        let mut words = text.split(',').skip(offset);
        let word = words.next().ok_or("dictionary offset out of bounds")?;
        Ok(DecodePage {
            content: json!({"word":word}),
            next_offset: words.next().map(|_| offset + 1),
        })
    }
}

#[tokio::test]
async fn registered_format_decoder_accepts_only_authorized_bytes_and_pins_each_page() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("alphabet.mzdct");
    std::fs::write(&path, b"DICT\x00alpha,beta").unwrap();
    let extensions = Decoders::new(vec![Arc::new(TestDictionaryDecoder)]).unwrap();
    let reader = tool(root.path()).with_decoders(extensions);
    let first = observation(&reader, json!({"path":"alphabet.mzdct"})).await;
    assert_eq!(first["view"], "rows");
    assert_eq!(first["content"]["word"], "alpha");
    let second = observation(&reader, first["next"].clone()).await;
    assert_eq!(second["content"]["word"], "beta");
    assert_eq!(second["complete"], true);
    std::fs::write(&path, b"DICT\x00alpha,changed").unwrap();
    let error = reader
        .execute_result(&first["next"].to_string())
        .await
        .unwrap_err();
    assert!(error.to_string().contains("READ_VERSION_CHANGED"));
}

#[tokio::test]
async fn tar_selection_and_existing_subtitles_keep_provenance_without_automatic_derivation() {
    let root = tempfile::tempdir().unwrap();
    let mut tar = tar::Builder::new(std::fs::File::create(root.path().join("bundle.tar")).unwrap());
    let mut header = tar::Header::new_ustar();
    let bytes = b"real tar member";
    header.set_size(bytes.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    tar.append_data(&mut header, "inside.txt", bytes.as_slice())
        .unwrap();
    tar.into_inner().unwrap();
    let tool = tool(root.path());
    let listing = observation(&tool, json!({"path":"bundle.tar"})).await;
    let member = observation(&tool, listing["content"]["entries"][0]["request"].clone()).await;
    assert_eq!(member["content"]["text"], "real tar member");
    assert!(!root.path().join("inside.txt").exists());
    std::fs::write(
        root.path().join("captions.vtt"),
        "WEBVTT\n\n00:00.010 --> 00:00.500\nfirst\n\n00:00.500 --> 00:01.300\ncaption two\n",
    )
    .unwrap();
    let text = observation(
        &tool,
        json!({"path":"captions.vtt","view":"transcript","select":{"start_ms":500,"end_ms":750}}),
    )
    .await;
    assert_eq!(text["content"]["generated"], false);
    assert_eq!(
        text["content"]["cues"],
        json!([{"start_ms":500,"end_ms":1300,"text":"caption two"}])
    );
}

#[tokio::test]
async fn image_crop_returns_real_pixels_and_unknown_explicit_metadata_remains_available() {
    let root = tempfile::tempdir().unwrap();
    let tool = tool(root.path());
    let mut img = image::RgbImage::from_pixel(10, 8, image::Rgb([255, 0, 0]));
    for x in 6..10 {
        img.put_pixel(x, 5, image::Rgb([0, 0, 255]));
    }
    img.save(root.path().join("image.png")).unwrap();
    let result = tool
        .execute_result(r#"{"path":"image.png","view":"image","select":{"crop":[6,5,4,1]}}"#)
        .await
        .unwrap();
    let bytes = STANDARD
        .decode(&result.model_attachments[0].data_base64)
        .unwrap();
    let pixels = image::load_from_memory(&bytes).unwrap().to_rgb8();
    assert_eq!(pixels.dimensions(), (4, 1));
    assert_eq!(pixels.get_pixel(0, 0).0, [0, 0, 255]);
    std::fs::write(root.path().join("unknown.bin"), b"\x00\xfforiginal").unwrap();
    let value = observation(&tool, json!({"ref":{"source":"file","id":"unknown.bin"}})).await;
    assert_eq!(value["view"], "metadata");
    assert_eq!(value["content"]["semantic_reader_available"], false);
}

#[tokio::test]
async fn registered_host_source_is_reauthorized_every_page_and_never_accepts_host_identity_from_arguments(
) {
    struct Demo {
        permitted: std::sync::atomic::AtomicBool,
        calls: std::sync::atomic::AtomicUsize,
    }
    use std::sync::atomic::Ordering;
    #[async_trait::async_trait]
    impl ReadSource for Demo {
        fn namespace(&self) -> &str {
            "host:demo"
        }
        fn views(&self) -> &[ReadView] {
            &[ReadView::Text]
        }
        async fn read(
            &self,
            route: &crate::tool::ToolExecutionJobContext,
            input: ReadSourceRequest,
        ) -> Result<ReadSourceReply, ReadError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if !self.permitted.load(Ordering::SeqCst)
                || route.initiating_principal_id.as_deref() != Some("human")
                || route.context_id != "project"
                || input.reference.id != "report"
            {
                return Err("READ_FORBIDDEN: current Host scope is not authorized".into());
            }
            Ok(ReadSourceReply {
                protocol: 1,
                reference: input.reference.pinned("17"),
                view: ReadView::Text,
                value: Some(json!({"text":"authorized"})),
                bytes: None,
                next_cursor: input.cursor.is_none().then(|| "page-two".into()),
            })
        }
    }
    let source = Arc::new(Demo {
        permitted: true.into(),
        calls: 0.into(),
    });
    let extensions = Sources::new(vec![source.clone()]).unwrap();
    let tool = ReadFileTool::default().with_sources(extensions);
    let request = json!({"ref":{"source":"host:demo","id":"report"},"view":"text"});
    assert!(tool.definition().description.contains("host:demo"));
    assert!(tool
        .execute_result(&request.to_string())
        .await
        .unwrap_err()
        .to_string()
        .contains("Runtime-owned"));
    let route = crate::tool::ToolExecutionJobContext {
        parent_job_id: "job".into(),
        activation_id: "activation".into(),
        thread_id: "thread".into(),
        agent_id: "agent".into(),
        context_id: "project".into(),
        session_id: "session".into(),
        initiating_principal_id: Some("human".into()),
        target_id: "target-default".into(),
        tool_call_id: "call".into(),
    };
    crate::tool::CURRENT_EXECUTION_JOB
        .scope(
            Some(route),
            crate::tool::CURRENT_PRINCIPAL_ID.scope(Some("human".into()), async {
                let first = observation(&tool, request.clone()).await;
                assert_eq!(first["ref"]["revision"], "17");
                assert_eq!(first["next"]["cursor"], "page-two");
                let mut wrong = first["next"].clone();
                wrong["ref"]["revision"] = json!("18");
                assert!(tool
                    .execute_result(&wrong.to_string())
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("READ_VERSION_CHANGED"));
                let second = observation(&tool, first["next"].clone()).await;
                assert_eq!(second["complete"], true);
                source.permitted.store(false, Ordering::SeqCst);
                assert!(tool
                    .execute_result(&first["next"].to_string())
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("READ_FORBIDDEN"));
            }),
        )
        .await;
    assert_eq!(source.calls.load(Ordering::SeqCst), 4);
    let invocation = crate::execution_target::split_target_argument(
        r#"{"ref":{"source":"workspace:other-node","id":"evidence.pdf"}}"#,
    )
    .unwrap();
    assert_eq!(source_target(&invocation).unwrap(), "other-node");
    let conflicting=crate::execution_target::split_target_argument(r#"{"target":"target-default","ref":{"source":"workspace:other-node","id":"evidence.pdf"}}"#).unwrap();
    assert!(source_target(&conflicting).is_err());
}

#[tokio::test]
#[ignore = "requires locally installed, isolated FFmpeg decoders"]
async fn real_decoders_read_pdf_pages_and_vfr_frames_with_nonzero_origin_and_rotation() {
    let root = tempfile::tempdir().unwrap();
    let tool = tool(root.path());
    std::fs::write(root.path().join("evidence.pdf"), pdf_fixture()).unwrap();
    let first = observation(&tool, json!({"path":"evidence.pdf"})).await;
    assert!(first["content"]["text"]
        .as_str()
        .unwrap()
        .contains("first page"));
    assert!(!first["content"]["text"]
        .as_str()
        .unwrap()
        .contains("Second"));
    let second = observation(&tool, first["next"].clone()).await;
    assert!(second["content"]["text"]
        .as_str()
        .unwrap()
        .contains("Second page evidence"));
    assert_eq!(second["complete"], true);
    let picture = tool
        .execute_result(r#"{"path":"evidence.pdf","view":"image","select":{"page":2}}"#)
        .await
        .unwrap();
    assert_eq!(picture.model_attachments[0].media_type, "image/png");
    let png = STANDARD
        .decode(&picture.model_attachments[0].data_base64)
        .unwrap();
    assert!(image::load_from_memory(&png)
        .unwrap()
        .into_luma8()
        .pixels()
        .any(|p| p.0[0] < 60));
    let build = std::process::Command::new("ffmpeg")
        .current_dir(root.path())
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=red:size=64x32:r=10:d=1",
            "-f",
            "lavfi",
            "-i",
            "color=blue:size=64x32:r=10:d=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=16000:duration=2",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0,select='eq(n,0)+eq(n,3)+eq(n,10)+eq(n,17)'[video]",
            "-map",
            "[video]",
            "-map",
            "2:a",
            "-fps_mode",
            "vfr",
            "-c:v",
            "libx264",
            "-g",
            "200",
            "-c:a",
            "aac",
            "base.mp4",
        ])
        .output()
        .unwrap();
    assert!(
        build.status.success(),
        "{}",
        String::from_utf8_lossy(&build.stderr)
    );
    let rotate = std::process::Command::new("ffmpeg")
        .current_dir(root.path())
        .args([
            "-y",
            "-v",
            "error",
            "-display_rotation",
            "90",
            "-i",
            "base.mp4",
            "-c",
            "copy",
            "-output_ts_offset",
            "2",
            "sample.mov",
        ])
        .output()
        .unwrap();
    assert!(
        rotate.status.success(),
        "{}",
        String::from_utf8_lossy(&rotate.stderr)
    );
    let meta = observation(&tool, json!({"path":"sample.mov"})).await;
    assert_eq!(meta["content"]["kind"], "video");
    assert!(meta["content"]["tracks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["codec_type"] == "audio"));
    let result=tool.execute_result(r#"{"path":"sample.mov","view":"frames","select":{"start_ms":450,"end_ms":1950,"max_frames":2}}"#).await.unwrap();
    let pixels = result
        .model_attachments
        .iter()
        .map(|a| {
            let bytes = STANDARD.decode(&a.data_base64).unwrap();
            let image = image::load_from_memory(&bytes).unwrap().to_rgb8();
            assert_eq!(image.dimensions(), (32, 64));
            image.get_pixel(12, 12).0
        })
        .collect::<Vec<_>>();
    assert!(pixels[0][0] > 190 && pixels[0][2] < 50, "{pixels:?}");
    assert!(pixels[1][2] > 190 && pixels[1][0] < 50, "{pixels:?}");
    let observation: Value = serde_json::from_str(&result.text).unwrap();
    assert!(
        observation["content"]["frames"][0]["presentation_ms"]
            .as_u64()
            .unwrap()
            .abs_diff(364)
            < 16,
        "{observation}"
    );
    assert!(
        observation["content"]["frames"][1]["presentation_ms"]
            .as_u64()
            .unwrap()
            .abs_diff(1064)
            < 16,
        "{observation}"
    );
    let clip = tool
        .execute_result(
            r#"{"path":"sample.mov","view":"clip","select":{"start_ms":400,"end_ms":1400}}"#,
        )
        .await
        .unwrap();
    assert_eq!(clip.model_attachments[0].media_type, "video/mp4");
    assert_eq!(
        serde_json::from_str::<Value>(&clip.text).unwrap()["content"]["contains_audio"],
        true
    );
}

#[tokio::test]
#[ignore = "requires the isolated Tesseract decoder and its English language pack"]
async fn image_ocr_extracts_real_text_from_pixels_and_marks_it_derived() {
    let root = tempfile::tempdir().unwrap();
    let bytes = pdf_fixture();
    std::fs::write(root.path().join("source.pdf"), bytes).unwrap();
    let tool = tool(root.path());
    let decoded = observation(
        &tool,
        json!({"path":"source.pdf","view":"ocr","select":{"page":2,"language":"eng"}}),
    )
    .await;
    assert!(decoded["content"]["text"]
        .as_str()
        .unwrap()
        .to_lowercase()
        .contains("second page"));
    assert_eq!(decoded["content"]["location"]["derived"], true);
    assert_eq!(decoded["content"]["location"]["page"], 2);
}

#[tokio::test]
async fn uri_and_url_attachment_reads_route_through_image_crop_pipeline() {
    let mut png = Vec::new();
    let img = image::RgbaImage::from_pixel(16, 16, image::Rgba([220, 40, 20, 255]));
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();

    for call in [
        json!({
            "uri": "morphz://attachment/event/shot",
            "view": "image",
            "select": {"crop": [2, 2, 8, 6]}
        }),
        json!({
            "url": "morphz://attachment/event/shot",
            "view": "image",
            "select": {"crop": [2, 2, 8, 6]}
        }),
    ] {
        let args = crate::tool::parse_file_read_args(&call.to_string()).unwrap();
        assert_eq!(args.path, "morphz://attachment/event/shot");
        let result = crate::tool::format_read_bytes_result(
            &args,
            "shot.png",
            png.clone(),
            1024 * 1024,
            None,
            Decoders::default(),
        )
        .await
        .unwrap();
        let body: Value = serde_json::from_str(&result.text).unwrap();
        assert_eq!(body["kind"], "resource_read");
        assert_eq!(body["view"], "image");
        assert_eq!(body["ref"]["source"], "attachment");
        assert_eq!(body["ref"]["id"], "morphz://attachment/event/shot");
        assert_eq!(result.model_attachments.len(), 1);
        assert_eq!(result.model_attachments[0].media_type, "image/png");
        let cropped = STANDARD
            .decode(&result.model_attachments[0].data_base64)
            .unwrap();
        let cropped_img = image::load_from_memory(&cropped).unwrap();
        assert_eq!((cropped_img.width(), cropped_img.height()), (8, 6));
    }
}

fn single_page_pdf_fixture(stream_content: &str, encrypt_dict: bool) -> Vec<u8> {
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 280 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
        format!(
            "<< /Length {} >>\nstream\n{stream_content}\nendstream",
            stream_content.len()
        ),
    ];
    if encrypt_dict {
        objects.push(
            "<< /Filter /Standard /V 1 /R 2 /O (01234567890123456789012345678901) /U (01234567890123456789012345678901) /P -4 >>"
                .to_owned(),
        );
    }
    let mut offsets = vec![];
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        writeln!(out, "{} 0 obj\n{object}\nendobj", index + 1).unwrap();
    }
    let table = out.len();
    writeln!(out, "xref\n0 {}\n0000000000 65535 f ", offsets.len() + 1).unwrap();
    for offset in offsets {
        writeln!(out, "{offset:010} 00000 n ").unwrap();
    }
    let encrypt_entry = if encrypt_dict { " /Encrypt 6 0 R" } else { "" };
    writeln!(
        out,
        "trailer\n<< /Size {} /Root 1 0 R{encrypt_entry} >>\nstartxref\n{table}\n%%EOF",
        objects.len() + 1
    )
    .unwrap();
    out
}

#[tokio::test]
async fn builtin_pdf_reads_metadata_paginated_text_and_rendered_page_images_without_poppler() {
    let root = tempfile::tempdir().unwrap();
    let reader = tool(root.path());
    std::fs::write(root.path().join("evidence.pdf"), pdf_fixture()).unwrap();

    let meta = observation(&reader, json!({"path":"evidence.pdf","view":"metadata"})).await;
    assert_eq!(meta["content"]["kind"], "pdf");
    assert_eq!(meta["content"]["pages"], 2);
    let views = meta["content"]["available_views"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    for required in ["metadata", "text", "image", "bytes"] {
        assert!(views.contains(&required), "{views:?}");
    }
    assert_eq!(views.contains(&"ocr"), super::ocr_available());

    let first = observation(&reader, json!({"path":"evidence.pdf"})).await;
    let first_text = first["content"]["text"].as_str().unwrap();
    assert!(first_text.contains("Only the first page"), "{first_text}");
    assert!(!first_text.contains("Second"), "{first_text}");
    assert_eq!(first["content"]["status"], "extracted");
    assert_eq!(first["complete"], false);

    let second = observation(&reader, first["next"].clone()).await;
    let second_text = second["content"]["text"].as_str().unwrap();
    assert!(
        second_text.contains("Second page evidence"),
        "{second_text}"
    );
    assert_eq!(second["complete"], true);

    let oob = reader
        .execute_result(r#"{"path":"evidence.pdf","view":"text","select":{"page":3}}"#)
        .await
        .unwrap_err()
        .to_string();
    assert!(oob.contains("READ_RANGE"), "{oob}");

    let picture = reader
        .execute_result(r#"{"path":"evidence.pdf","view":"image","select":{"page":2}}"#)
        .await
        .unwrap();
    let pic_meta: Value = serde_json::from_str(&picture.text).unwrap();
    assert_eq!(pic_meta["content"]["derived_from"], "pdf_render");
    assert_eq!(pic_meta["content"]["page"], 2);
    assert_eq!(picture.model_attachments.len(), 1);
    assert_eq!(picture.model_attachments[0].media_type, "image/png");
    let png = STANDARD
        .decode(&picture.model_attachments[0].data_base64)
        .unwrap();
    let luma = image::load_from_memory(&png).unwrap().into_luma8();
    assert!(luma.pixels().any(|p| p.0[0] < 60));
    assert!(luma.pixels().any(|p| p.0[0] > 240));

    std::fs::write(
        root.path().join("blank.pdf"),
        single_page_pdf_fixture("", false),
    )
    .unwrap();
    let blank = observation(&reader, json!({"path":"blank.pdf"})).await;
    assert_eq!(blank["content"]["text"], "");
    assert_eq!(
        blank["content"]["status"],
        if super::ocr_available() {
            "no_text_layer_try_image_or_ocr"
        } else {
            "no_text_layer_try_image"
        }
    );

    std::fs::write(
        root.path().join("corrupt.pdf"),
        b"%PDF-1.4\nnot-a-valid-pdf",
    )
    .unwrap();
    let corrupt_err = reader
        .execute_result(r#"{"path":"corrupt.pdf","view":"text"}"#)
        .await
        .unwrap_err()
        .to_string();
    assert!(corrupt_err.contains("READ_DECODE_FAILED"), "{corrupt_err}");

    std::fs::write(
        root.path().join("encrypted.pdf"),
        single_page_pdf_fixture("BT /F1 12 Tf 20 50 Td (Secret) Tj ET", true),
    )
    .unwrap();
    let encrypted_err = reader
        .execute_result(r#"{"path":"encrypted.pdf","view":"text"}"#)
        .await
        .unwrap_err()
        .to_string();
    assert!(encrypted_err.contains("READ_FORBIDDEN"), "{encrypted_err}");

    std::fs::write(
        root.path().join("fill_stroke.pdf"),
        single_page_pdf_fixture("BT /F1 18 Tf 2 Tr 20 50 Td (StrokedOnce) Tj ET", false),
    )
    .unwrap();
    let stroked = observation(&reader, json!({"path":"fill_stroke.pdf"})).await;
    let stroked_text = stroked["content"]["text"].as_str().unwrap();
    assert_eq!(
        stroked_text.matches("StrokedOnce").count(),
        1,
        "{stroked_text}"
    );
}

#[tokio::test]
async fn ocr_availability_is_reflected_honestly_in_schema_metadata_and_error_guidance() {
    let root = tempfile::tempdir().unwrap();
    let reader = tool(root.path());
    let has_ocr = super::ocr_available();

    let def = reader.definition();
    let view_enum = def.parameters["properties"]["view"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(view_enum.contains(&"ocr"), has_ocr, "{view_enum:?}");
    let select_props = def.parameters["properties"]["select"]["properties"]
        .as_object()
        .unwrap();
    assert_eq!(select_props.contains_key("language"), has_ocr);

    let mut png = Vec::new();
    let img = image::RgbaImage::from_pixel(16, 16, image::Rgba([255, 255, 255, 255]));
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let img_path = root.path().join("sample.png");
    std::fs::write(&img_path, &png).unwrap();

    let local_meta = observation(&reader, json!({"path":"sample.png","view":"metadata"})).await;
    let local_views = local_meta["content"]["available_views"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(local_views.contains(&"ocr"), has_ocr, "{local_views:?}");

    let att_args = crate::tool::parse_file_read_args(
        r#"{"path":"morphz://attachment/event/img","view":"metadata"}"#,
    )
    .unwrap();
    let att_meta_res = crate::tool::format_read_bytes_result(
        &att_args,
        "sample.png",
        png.clone(),
        1024 * 1024,
        None,
        Decoders::default(),
    )
    .await
    .unwrap();
    let att_meta: Value = serde_json::from_str(&att_meta_res.text).unwrap();
    let att_views = att_meta["content"]["available_views"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(att_views.contains(&"ocr"), has_ocr, "{att_views:?}");

    if !has_ocr {
        let img_ocr_err = reader
            .execute_result(r#"{"path":"sample.png","view":"ocr"}"#)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            img_ocr_err.contains("READ_DECODER_UNAVAILABLE")
                && img_ocr_err.contains("view \"image\""),
            "{img_ocr_err}"
        );

        std::fs::write(root.path().join("evidence.pdf"), pdf_fixture()).unwrap();
        let pdf_ocr_err = reader
            .execute_result(r#"{"path":"evidence.pdf","view":"ocr","select":{"page":1}}"#)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            pdf_ocr_err.contains("READ_DECODER_UNAVAILABLE")
                && pdf_ocr_err.contains("view \"image\""),
            "{pdf_ocr_err}"
        );
    }
}

#[tokio::test]
async fn json_whole_view_is_compact_but_prior_offsets_and_raw_text_keep_their_layout() {
    let root = tempfile::tempdir().unwrap();
    let reader = tool(root.path());
    let selected = json!({"key": ["a   b", "中文\n\t", 37, {"quote": "\""}]});
    let original = format!("  {}\n", serde_json::to_string_pretty(&selected).unwrap());
    std::fs::write(root.path().join("data.json"), &original).unwrap();
    let full = observation(&reader, json!({"path":"data.json","view":"json"})).await;
    assert_eq!(full["content"]["text"], selected.to_string());
    assert_eq!(full["content"]["end"], selected.to_string().chars().count());
    assert_eq!(full["complete"], true);
    assert!(full["next"].is_null());
    let raw = observation(&reader, json!({"path":"data.json","view":"text"})).await;
    assert_eq!(raw["content"]["text"], original);

    // Old continuations use character positions in the indented representation.
    let mut part = observation(
        &reader,
        json!({"path":"data.json","view":"json","select":{"limit":17}}),
    )
    .await;
    let mut assembled = String::new();
    for _ in 0..16 {
        assert_eq!(part["content"]["offset"], assembled.chars().count());
        assembled.push_str(part["content"]["text"].as_str().unwrap());
        assert_eq!(part["content"]["end"], assembled.chars().count());
        if part["complete"] == true {
            break;
        }
        let mut next = part["next"].clone();
        next["select"]["limit"] = json!(256);
        part = observation(&reader, next).await;
    }
    assert_eq!(part["complete"], true);
    assert_eq!(assembled, serde_json::to_string_pretty(&selected).unwrap());
}
