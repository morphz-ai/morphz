use super::*;

fn declaration(id: &str, draft: &str) -> NewMessageAttachmentStage {
    NewMessageAttachmentStage {
        stage_id: id.into(),
        principal_id: "stage-human".into(),
        session_id: "stage-session".into(),
        client_message_id: draft.into(),
        name: "TEST.txt".into(),
        media_type: "text/plain".into(),
        size_bytes: 8,
        expected_sha256: None,
    }
}
fn limits() -> ModelInputLimits {
    ModelInputLimits {
        max_attachments: Some(8),
        max_attachment_bytes: Some(1024),
        max_total_bytes: Some(4096),
    }
}

#[tokio::test]
async fn attachment_directory_pages_preserve_offsets_and_do_not_repair_or_hash_bodies() {
    let directory = tempfile::tempdir().unwrap();
    let store =
        MessageAttachmentStageStore::new(directory.path(), Duration::from_secs(3600)).unwrap();
    for i in 0..18 {
        store
            .create(
                declaration(
                    &format!("stage-{i:04}"),
                    if i < 14 { "draft-a" } else { "draft-b" },
                ),
                limits(),
            )
            .await
            .unwrap();
    }
    let path = store
        .stage_directory("stage-session", "stage-0000")
        .unwrap();
    tokio::fs::write(path.join("content"), b"12345678")
        .await
        .unwrap();
    let before = tokio::fs::read(path.join("manifest.json")).await.unwrap();
    // Unindexed garbage must not be read by product lists or healthy restart.
    let poison = store.root.join("TEST-unselected").join("TEST-unselected");
    tokio::fs::create_dir_all(&poison).await.unwrap();
    tokio::fs::write(poison.join("manifest.json"), b"invalid-json")
        .await
        .unwrap();
    let mut cursor = None;
    let mut seen = std::collections::BTreeSet::new();
    loop {
        let page = store
            .list(
                "stage-human",
                "stage-session",
                Some("draft-a"),
                cursor.as_deref(),
                3,
            )
            .await
            .unwrap();
        assert!(page.stages.len() <= 3);
        for row in page.stages {
            assert_eq!(row.client_message_id, "draft-a");
            assert!(seen.insert(row.stage_id.clone()));
            if row.stage_id == "stage-0000" {
                assert_eq!(row.offset, 8);
                assert!(row.sha256.is_none());
                assert_eq!(row.status, MessageAttachmentStageStatus::Uploading);
            }
        }
        if !page.has_more {
            break;
        }
        assert_ne!(cursor, page.next_cursor);
        cursor = page.next_cursor;
    }
    assert_eq!(seen.len(), 14);
    assert_eq!(
        tokio::fs::read(path.join("manifest.json")).await.unwrap(),
        before,
        "list is not upload recovery"
    );
    assert!(store
        .list(
            "stage-human",
            "stage-session",
            Some("draft-b"),
            cursor.as_deref(),
            3
        )
        .await
        .is_err());
    assert!(store
        .list("other-human", "stage-session", None, None, 3)
        .await
        .unwrap()
        .stages
        .is_empty());
    let restarted =
        MessageAttachmentStageStore::new(directory.path(), Duration::from_secs(3600)).unwrap();
    assert_eq!(
        restarted
            .list("stage-human", "stage-session", Some("draft-a"), None, 3)
            .await
            .unwrap()
            .stages
            .len(),
        3
    );
    // Exact opening may recover the completed upload. The list must not.
    let exact = restarted
        .inspect("stage-human", "stage-session", "stage-0000")
        .await
        .unwrap();
    assert_eq!(exact.offset, 8);
    assert!(exact.sha256.is_some());
    assert_eq!(exact.status, MessageAttachmentStageStatus::Ready);
    restarted
        .cancel("stage-human", "stage-session", "stage-0000")
        .await
        .unwrap();
    assert!(restarted
        .list("stage-human", "stage-session", Some("draft-a"), None, 100)
        .await
        .unwrap()
        .stages
        .iter()
        .all(|row| row.stage_id != "stage-0000"));
    tokio::fs::remove_file(
        store
            .stage_directory("stage-session", "stage-0001")
            .unwrap()
            .join("manifest.json"),
    )
    .await
    .unwrap();
    assert_eq!(
        restarted
            .list("stage-human", "stage-session", Some("draft-a"), None, 100)
            .await
            .unwrap_err()
            .kind,
        MessageAttachmentStageErrorKind::Conflict,
        "an indexed unknown publication is an error, not a missing upload"
    );
}

#[tokio::test]
async fn legacy_stage_metadata_is_indexed_once_without_touching_upload_bytes() {
    let directory = tempfile::tempdir().unwrap();
    let store =
        MessageAttachmentStageStore::new(directory.path(), Duration::from_secs(3600)).unwrap();
    let now = Utc::now();
    let record = MessageAttachmentStage {
        stage_id: "legacy-stage".into(),
        principal_id: "stage-human".into(),
        session_id: "stage-session".into(),
        client_message_id: "draft-a".into(),
        name: "TEST.txt".into(),
        media_type: "text/plain".into(),
        size_bytes: 8,
        offset: 3,
        expected_sha256: None,
        sha256: None,
        status: MessageAttachmentStageStatus::Uploading,
        created_at: now,
        expires_at: now + chrono::Duration::hours(1),
        consumed_event_id: None,
    };
    let path = store
        .stage_directory("stage-session", "legacy-stage")
        .unwrap();
    tokio::fs::create_dir_all(&path).await.unwrap();
    tokio::fs::write(
        path.join("manifest.json"),
        serde_json::to_vec(&record).unwrap(),
    )
    .await
    .unwrap();
    tokio::fs::write(path.join("content.partial"), b"123")
        .await
        .unwrap();
    store.initialize_index().await.unwrap();
    let page = store
        .list("stage-human", "stage-session", Some("draft-a"), None, 7)
        .await
        .unwrap();
    assert_eq!(page.stages.len(), 1);
    assert_eq!(page.stages[0].offset, 3);
    let poison = store.root.join("TEST-unselected").join("TEST-unselected");
    tokio::fs::create_dir_all(&poison).await.unwrap();
    tokio::fs::write(poison.join("manifest.json"), b"broken")
        .await
        .unwrap();
    let restarted =
        MessageAttachmentStageStore::new(directory.path(), Duration::from_secs(3600)).unwrap();
    restarted.initialize_index().await.unwrap();
    assert_eq!(
        restarted
            .list("stage-human", "stage-session", None, None, 7)
            .await
            .unwrap()
            .stages
            .len(),
        1
    );
    assert_eq!(
        tokio::fs::read(path.join("content.partial")).await.unwrap(),
        b"123"
    );
}

#[tokio::test]
async fn physical_stage_owner_is_durable_and_survives_a_directory_move() {
    let directory = tempfile::tempdir().unwrap();
    let first_root = directory.path().join("before");
    let moved_root = directory.path().join("after");
    let first = MessageAttachmentStageStore::new(&first_root, Duration::from_secs(3600)).unwrap();
    let owner = first.index_scope().await.unwrap();
    let peer = MessageAttachmentStageStore::new(&first_root, Duration::from_secs(3600)).unwrap();
    assert_eq!(peer.index_scope().await.unwrap(), owner);
    tokio::fs::rename(&first_root, &moved_root).await.unwrap();
    let moved = MessageAttachmentStageStore::new(&moved_root, Duration::from_secs(3600)).unwrap();
    assert_eq!(moved.index_scope().await.unwrap(), owner);
    let distinct = MessageAttachmentStageStore::new(
        directory.path().join("independent"),
        Duration::from_secs(3600),
    )
    .unwrap();
    assert_ne!(distinct.index_scope().await.unwrap(), owner);
}
