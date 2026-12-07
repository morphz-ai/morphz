use super::*;
use crate::memory::{stage_index::StageLocator, AttachmentStageIndexStore};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
pub struct MessageAttachmentStagePage {
    pub stages: Vec<MessageAttachmentStage>,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}

impl MessageAttachmentStageStore {
    pub fn with_index(mut self, index: Arc<dyn AttachmentStageIndexStore>) -> Self {
        self.catalog = Arc::new(OnceCell::new_with(Some(index)));
        self
    }
    /// A persisted physical-root identity, not an absolute-path hash: two
    /// hosts may use the same path while sharing PostgreSQL. Healthy reads
    /// use the OnceCell; creating this identity is upgrade/startup work only.
    pub(super) async fn index_scope(&self) -> MessageAttachmentStageResult<String> {
        self.root_identity
            .get_or_try_init(|| async {
                let parent = self
                    .root
                    .parent()
                    .ok_or_else(|| stage_invalid("stage root has no parent"))?
                    .to_owned();
                tokio::task::spawn_blocking(move || -> MessageAttachmentStageResult<String> {
                    use std::io::{Read, Write};
                    std::fs::create_dir_all(&parent)
                        .map_err(MessageAttachmentStageError::internal)?;
                    let path = parent.join("stage-owner-v1");
                    if !path
                        .try_exists()
                        .map_err(MessageAttachmentStageError::internal)?
                    {
                        let mut random = [0u8; 32];
                        getrandom::fill(&mut random)
                            .map_err(MessageAttachmentStageError::internal)?;
                        let id = format!("{:x}", Sha256::digest(random));
                        let mut file = tempfile::NamedTempFile::new_in(&parent)
                            .map_err(MessageAttachmentStageError::internal)?;
                        file.write_all(id.as_bytes())
                            .map_err(MessageAttachmentStageError::internal)?;
                        file.as_file()
                            .sync_all()
                            .map_err(MessageAttachmentStageError::internal)?;
                        match file.persist_noclobber(&path) {
                            Ok(_) => {}
                            Err(error)
                                if error.error.kind() == std::io::ErrorKind::AlreadyExists => {}
                            Err(error) => return Err(MessageAttachmentStageError::internal(error)),
                        }
                        #[cfg(unix)]
                        std::fs::File::open(&parent)
                            .and_then(|directory| directory.sync_all())
                            .map_err(MessageAttachmentStageError::internal)?;
                    }
                    let mut id = String::new();
                    std::fs::File::open(&path)
                        .map_err(MessageAttachmentStageError::internal)?
                        .take(65)
                        .read_to_string(&mut id)
                        .map_err(MessageAttachmentStageError::internal)?;
                    if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                        return Err(stage_invalid(
                            "attachment root identity is invalid; existing stages were preserved",
                        ));
                    }
                    Ok(id)
                })
                .await
                .map_err(MessageAttachmentStageError::internal)?
            })
            .await
            .cloned()
    }
    pub(super) async fn index(
        &self,
    ) -> MessageAttachmentStageResult<&Arc<dyn AttachmentStageIndexStore>> {
        self.catalog
            .get_or_try_init(|| async {
                // Standalone staging users keep a durable local index. Runtime
                // injects its native/remote authority instead of this test/library path.
                let parent = self
                    .root
                    .parent()
                    .ok_or_else(|| stage_invalid("stage root has no parent"))?;
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(MessageAttachmentStageError::internal)?;
                let path = parent.join("attachment-stage-index.sqlite3");
                let store = crate::memory::sqlite::SqliteStore::new(
                    path.to_str()
                        .ok_or_else(|| stage_invalid("invalid stage index path"))?,
                )
                .await
                .map_err(MessageAttachmentStageError::internal)?;
                Ok::<Arc<dyn AttachmentStageIndexStore>, MessageAttachmentStageError>(Arc::new(
                    store,
                ))
            })
            .await
    }
    pub(super) async fn index_record(
        &self,
        record: &MessageAttachmentStage,
    ) -> MessageAttachmentStageResult<()> {
        self.index()
            .await?
            .upsert_stage_locator(&StageLocator {
                root_scope: self.index_scope().await?,
                principal_id: record.principal_id.clone(),
                session_id: record.session_id.clone(),
                client_message_id: record.client_message_id.clone(),
                stage_id: record.stage_id.clone(),
                created_at: record
                    .created_at
                    .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
                expires_at: record
                    .expires_at
                    .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
            })
            .await
            .map_err(MessageAttachmentStageError::internal)
    }
    pub(super) async fn manifest_metadata(
        &self,
        session: &str,
        stage: &str,
    ) -> MessageAttachmentStageResult<Option<MessageAttachmentStage>> {
        use tokio::io::AsyncReadExt;
        let path = self.stage_directory(session, stage)?.join("manifest.json");
        let file = match tokio::fs::File::open(path).await {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(MessageAttachmentStageError::internal(error)),
        };
        let mut bytes = Vec::new();
        file.take(16385)
            .read_to_end(&mut bytes)
            .await
            .map_err(MessageAttachmentStageError::internal)?;
        if bytes.len() > 16384 {
            return Err(stage_exhausted(
                "attachment metadata exceeds its byte budget",
            ));
        }
        let record: MessageAttachmentStage =
            serde_json::from_slice(&bytes).map_err(MessageAttachmentStageError::internal)?;
        if record.session_id != session || record.stage_id != stage {
            return Err(stage_invalid("attachment manifest identity mismatch"));
        }
        Ok(Some(record))
    }
    /// One-time upgrade, before Runtime serves product reads. Native durable
    /// completion prevents scans on healthy reads/restarts. Iteration retains
    /// only one legacy manifest at a time; no upload bytes are opened.
    pub async fn initialize_index(&self) -> MessageAttachmentStageResult<()> {
        self.catalog_ready
            .get_or_try_init(|| async {
                let index = self.index().await?;
                let scope = self.index_scope().await?;
                if index
                    .stage_index_ready(&scope)
                    .await
                    .map_err(MessageAttachmentStageError::internal)?
                {
                    return Ok(());
                }
                if tokio::fs::try_exists(&self.root)
                    .await
                    .map_err(MessageAttachmentStageError::internal)?
                {
                    let mut sessions = tokio::fs::read_dir(&self.root)
                        .await
                        .map_err(MessageAttachmentStageError::internal)?;
                    let mut count = 0usize;
                    while let Some(session) = sessions
                        .next_entry()
                        .await
                        .map_err(MessageAttachmentStageError::internal)?
                    {
                        if !session
                            .file_type()
                            .await
                            .map_err(MessageAttachmentStageError::internal)?
                            .is_dir()
                        {
                            continue;
                        }
                        let mut stages = tokio::fs::read_dir(session.path())
                            .await
                            .map_err(MessageAttachmentStageError::internal)?;
                        while let Some(stage) = stages
                            .next_entry()
                            .await
                            .map_err(MessageAttachmentStageError::internal)?
                        {
                            if !stage
                                .file_type()
                                .await
                                .map_err(MessageAttachmentStageError::internal)?
                                .is_dir()
                            {
                                continue;
                            }
                            // Read only the fixed-size locator manifest. Decode its
                            // IDs, then verify the original hashed directory identity.
                            use tokio::io::AsyncReadExt;
                            let path = stage.path().join("manifest.json");
                            let mut bytes = Vec::new();
                            let file = match tokio::fs::File::open(path).await {
                                Ok(file) => file,
                                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                                    continue
                                }
                                Err(error) => {
                                    return Err(MessageAttachmentStageError::internal(error))
                                }
                            };
                            file.take(16385)
                                .read_to_end(&mut bytes)
                                .await
                                .map_err(MessageAttachmentStageError::internal)?;
                            if bytes.len() > 16384 {
                                return Err(stage_exhausted(
                                    "legacy attachment manifest exceeds metadata budget",
                                ));
                            }
                            let record: MessageAttachmentStage = serde_json::from_slice(&bytes)
                                .map_err(MessageAttachmentStageError::internal)?;
                            if self.stage_directory(&record.session_id, &record.stage_id)?
                                != stage.path()
                            {
                                return Err(stage_invalid(
                                    "legacy attachment directory identity mismatch",
                                ));
                            }
                            self.index_record(&record).await?;
                            count += 1;
                            if count.is_multiple_of(64) {
                                tokio::task::yield_now().await;
                            }
                        }
                    }
                }
                index
                    .complete_stage_index(&scope)
                    .await
                    .map_err(MessageAttachmentStageError::internal)?;
                Ok::<(), MessageAttachmentStageError>(())
            })
            .await?;
        Ok(())
    }

    pub async fn list(
        &self,
        principal: &str,
        session: &str,
        draft: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> MessageAttachmentStageResult<MessageAttachmentStagePage> {
        let scope = self.index_scope().await?;
        let budget = crate::memory::product_page::ReadPage::new(
            serde_json::to_string(&(
                "stages",
                &scope,
                Some(principal),
                Some(session),
                draft,
                false,
            ))
            .map_err(MessageAttachmentStageError::internal)?,
            cursor.map(str::to_owned),
            limit,
        );
        budget
            .key()
            .map_err(|error| stage_invalid(error.to_string()))?;
        if let Some(draft) = draft {
            validate_stage_identifier(draft, "client_message_id")?;
        }
        self.initialize_index().await?;
        let page = self
            .index()
            .await?
            .stage_locator_page(
                &scope,
                crate::memory::stage_index::StageLocatorFilter::owner(principal, session, draft),
                cursor,
                limit,
            )
            .await
            .map_err(MessageAttachmentStageError::internal)?;
        let mut stages = Vec::new();
        for locator in page.items {
            let lock = self.stage_lock(session, &locator.stage_id).await;
            let _guard = lock.lock().await;
            let mut record = self
                .manifest_metadata(session, &locator.stage_id)
                .await?
                .ok_or_else(|| {
                    MessageAttachmentStageError::new(
                        MessageAttachmentStageErrorKind::Conflict,
                        "attachment publication is incomplete; retry the exact stage",
                    )
                })?;
            if record.principal_id != principal
                || record.client_message_id != locator.client_message_id
                || record
                    .expires_at
                    .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
                    != locator.expires_at
            {
                return Err(MessageAttachmentStageError::new(
                    MessageAttachmentStageErrorKind::Conflict,
                    "attachment metadata changed while reading its page",
                ));
            }
            // Stat is metadata. Listing must never hash/read attachment bytes.
            for name in ["content", "content.partial"] {
                match tokio::fs::metadata(
                    self.stage_directory(session, &record.stage_id)?.join(name),
                )
                .await
                {
                    Ok(meta) => {
                        record.offset = meta.len();
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(MessageAttachmentStageError::internal(error)),
                }
            }
            stages.push(record);
        }

        let mut bounded = budget
            .finish(stages, |row| {
                (
                    row.expires_at
                        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
                    serde_json::to_string(&(&row.session_id, &row.stage_id)).expect("identity"),
                )
            })
            .map_err(MessageAttachmentStageError::internal)?;
        if !bounded.has_more && page.has_more {
            bounded.has_more = true;
            bounded.next_cursor = page.next_cursor;
        }
        Ok(MessageAttachmentStagePage {
            stages: bounded.items,
            has_more: bounded.has_more,
            next_cursor: bounded.next_cursor,
        })
    }

    pub async fn reap_expired(&self) -> MessageAttachmentStageResult<usize> {
        self.initialize_index().await?;
        let scope = self.index_scope().await?;
        let mut cursor = None;
        let mut removed = 0;
        loop {
            let page = self
                .index()
                .await?
                .stage_locator_page(
                    &scope,
                    crate::memory::stage_index::StageLocatorFilter::expired(),
                    cursor.as_deref(),
                    64,
                )
                .await
                .map_err(MessageAttachmentStageError::internal)?;
            for locator in page.items {
                let lock = self
                    .stage_lock(&locator.session_id, &locator.stage_id)
                    .await;
                let _guard = lock.lock().await;
                // Recheck under the same stage lock as upload/renewal.
                if let Some(record) = self
                    .manifest_metadata(&locator.session_id, &locator.stage_id)
                    .await?
                {
                    if record.expires_at > Utc::now() {
                        self.index_record(&record).await?;
                        continue;
                    }
                    remove_attachment_directory(
                        &self.stage_directory(&record.session_id, &record.stage_id)?,
                    )
                    .await
                    .map_err(MessageAttachmentStageError::internal)?;
                    removed += 1;
                }
                self.index()
                    .await?
                    .delete_stage_locator(&scope, &locator.session_id, &locator.stage_id)
                    .await
                    .map_err(MessageAttachmentStageError::internal)?;
            }
            if !page.has_more {
                break;
            }
            cursor = Some(
                page.next_cursor
                    .ok_or_else(|| stage_invalid("expiry cursor is missing"))?,
            );
        }
        Ok(removed)
    }
}
