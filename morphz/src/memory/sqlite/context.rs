use super::*;

#[async_trait::async_trait]
impl ContextStore for SqliteStore {
    async fn cognitive_capture_head(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
    ) -> Result<crate::context_store::ContextStateHead, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::sqlite::head(&self.pool, scope).await
    }
    async fn commit_cognitive_snapshot(
        &self,
        prepared: &crate::memory::cognitive_snapshot::Prepared,
    ) -> Result<crate::memory::cognitive_snapshot::Snapshot, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::sqlite::capture(&self.pool, prepared).await
    }
    async fn read_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        id: &str,
    ) -> Result<crate::memory::cognitive_snapshot::Snapshot, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::sqlite::get(&self.pool, scope, id).await
    }
    async fn list_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        page: &crate::memory::cognitive_snapshot::Directory,
    ) -> Result<crate::memory::cognitive_snapshot::Page, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::sqlite::list(&self.pool, scope, page).await
    }
    async fn release_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        id: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::cognitive_snapshot::sqlite::release(&self.pool, scope, id).await
    }

    async fn existing_cognitive_capture(
        &self,
        capture: &crate::memory::cognitive_snapshot::Capture,
    ) -> Result<
        Option<crate::memory::cognitive_snapshot::Receipt>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::cognitive_snapshot::sqlite::existing(&self.pool, capture).await
    }

    async fn commission_cognitive_branch(
        &self,
        request: &crate::memory::cognitive_branch::Commission,
    ) -> Result<crate::memory::cognitive_branch::Handoff, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_branch::sqlite::commission(&self.pool, request).await
    }
    async fn cognitive_branch_policy(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::memory::cognitive_branch::BranchPolicy>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::cognitive_branch::sqlite::policy(&self.pool, context_id).await
    }

    async fn cognitive_branch_materials(
        &self,
        context_id: &str,
        ids: &[String],
    ) -> Result<Vec<(String, String)>, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::cognitive_branch::sqlite::materials(&self.pool, context_id, ids).await
    }

    async fn register_fork_project(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        project: &crate::memory::fork_workspace::YaoProject,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::fork_workspace::sqlite::register(&self.pool, scope, project).await
    }
    async fn revoke_fork_project(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        handle: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::fork_workspace::sqlite::revoke(&self.pool, scope, handle).await
    }
    async fn operate_fork_workspace(
        &self,
        call: &crate::memory::fork_workspace::WorkspaceCall,
    ) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::fork_workspace::sqlite::operate(&self.pool, call).await
    }

    async fn seed_delegated_context(
        &self,
        request: &crate::memory::cognitive_branch::DelegationSeed,
    ) -> Result<crate::context_store::ContextStateHead, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_branch::sqlite::seed(&self.pool, request).await
    }

    async fn audit_cognitive_branch(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        request: &crate::memory::cognitive_branch::AuditRequest,
    ) -> Result<crate::memory::cognitive_branch::AuditPage, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_branch::sqlite::audit(&self.pool, scope, request).await
    }

    async fn end_branch_retention(
        &self,
        request: &crate::memory::cognitive_branch::EndRetention,
    ) -> Result<
        crate::memory::cognitive_branch::RetentionReceipt,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::cognitive_branch::sqlite::collect_branch(&self.pool, request).await
    }

    async fn page_branch_recall(
        &self,
        request: &crate::memory::RecallDocumentSearchRequest,
        seek: Option<&crate::memory::cognitive_branch::BranchSeek>,
    ) -> Result<
        crate::memory::cognitive_branch::BranchMatches,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::fork_recall::sqlite::branch_page(&self.pool, request, seek).await
    }

    async fn cognitive_dispatch_pending(
        &self,
        ctx: &str,
        session: &str,
        activation: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::cognitive_branch::sqlite::pending_dispatch(
            &self.pool, ctx, session, activation,
        )
        .await
    }

    async fn get_context_state(
        &self,
        context_id: &str,
    ) -> Result<Option<ContextStateRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut transaction = self.pool.begin().await?;
        let state = self
            .context_db
            .load_context_state_in_transaction(&mut transaction, context_id)
            .await?;
        transaction.commit().await?;
        Ok(state)
    }

    async fn get_context_state_head(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::context_store::ContextStateHead>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Ok(self.context_db.load_context_state_head(context_id).await?)
    }

    async fn get_context_frame_graph(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::context_store::ContextFrameGraphRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        let mut transaction = self.pool.begin().await?;
        let graph = self
            .context_db
            .load_context_frame_graph_in_transaction(&mut transaction, context_id)
            .await?;
        transaction.commit().await?;
        Ok(graph)
    }

    async fn list_context_state_summaries(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<ContextStateSummary>, Box<dyn std::error::Error + Send + Sync>> {
        if context_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut transaction = self.pool.begin().await?;
        let heads = self
            .context_db
            .load_context_state_heads_in_transaction(&mut transaction, context_ids)
            .await?;
        transaction.commit().await?;
        Ok(heads
            .into_iter()
            .map(|head| ContextStateSummary {
                context_id: head.context_id,
                revision: head.revision,
                updated_at: head.updated_at,
            })
            .collect())
    }

    async fn next_mind_transaction(
        &self,
        context_id: &str,
        after: u64,
        through: u64,
    ) -> Result<Option<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::mind_replay::sqlite_step(&self.pool, context_id, after, through).await
    }

    async fn get_context_snapshot_at_or_before(
        &self,
        context_id: &str,
        revision: u64,
    ) -> Result<Option<MindSnapshotRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let record = sqlx::query(
            r#"SELECT id, context_id, revision, state_json, state_hash,
                      head_event_id, created_at
               FROM mind_snapshots
               WHERE context_id = ? AND revision <= ?
               ORDER BY revision DESC
               LIMIT 1"#,
        )
        .bind(context_id)
        .bind(i64::try_from(revision)?)
        .fetch_optional(&self.pool)
        .await?
        .as_ref()
        .map(mind_snapshot_from_row)
        .transpose()?;
        Ok(crate::context_db_fork::sqlite::expand(&self.pool, record).await?)
    }

    async fn initialize_context_state(
        &self,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateRecord, Box<dyn std::error::Error + Send + Sync>> {
        self.initialize_context_state_impl(
            context_id,
            state,
            commitment,
            head_event_id,
            recall_documents,
        )
        .await
    }

    async fn commit_context_mutation_transaction(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: &crate::context_store::ContextMutationPlan,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, Box<dyn std::error::Error + Send + Sync>> {
        self.commit_context_mutation_transaction_impl(
            event,
            attention_updates,
            session_projection,
            mutation_plan,
            next_state,
            next_commitment,
            recall_documents,
        )
        .await
    }

    async fn commit_context_seed_transaction(
        &self,
        event: &Event,
        target_context_id: &str,
        source_context_id: &str,
        source_version: u64,
        source_state_hash: &str,
        projection_kind: &str,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, Box<dyn std::error::Error + Send + Sync>> {
        self.commit_context_seed_transaction_impl(
            event,
            target_context_id,
            source_context_id,
            source_version,
            source_state_hash,
            projection_kind,
            next_state,
            next_commitment,
            recall_documents,
        )
        .await
    }
}

impl SqliteStore {
    pub(in crate::memory::sqlite) async fn initialize_context_state_impl(
        &self,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateRecord, Box<dyn std::error::Error + Send + Sync>> {
        if commitment.revision() != state.version
            || commitment.state_hash() != crate::context_store::context_state_hash(state)?
        {
            return Err("Context initialization commitment differs from its typed state".into());
        }
        let mut tx = self.pool.begin().await?;
        let context =
            sqlx::query("UPDATE cognitive_contexts SET updated_at = updated_at WHERE id = ?")
                .bind(context_id)
                .execute(&mut *tx)
                .await?;
        if context.rows_affected() != 1 {
            return Err(format!("Context '{context_id}' 不存在").into());
        }
        let already_initialized = self
            .context_db
            .load_context_state_in_transaction(&mut tx, context_id)
            .await?
            .is_some();
        let installed = self
            .context_db
            .install_context_state_in_transaction(
                &mut tx,
                context_id,
                state,
                commitment,
                head_event_id,
                Utc::now(),
            )
            .await?;
        if !already_initialized {
            for document in recall_documents {
                enqueue_recall_document_in_transaction(&mut tx, document).await?;
            }
        }
        tx.commit().await?;
        Ok(installed)
    }
}

impl SqliteStore {
    pub(in crate::memory::sqlite) async fn begin_context_write_transaction(
        &self,
    ) -> Result<sqlx::Transaction<'_, Sqlite>, sqlx::Error> {
        // ContextDB reads its mutation basis before claiming the revision.
        // Reserve SQLite's writer first: a deferred read snapshot cannot be
        // promoted after another Runtime writer commits (SQLITE_BUSY_SNAPSHOT).
        self.pool.begin_with("BEGIN IMMEDIATE").await
    }

    // Mirrors the ContextStore transactional contract one-for-one so no
    // mutation, session projection, or Recall input can be dropped in an
    // adapter-specific wrapper.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::memory::sqlite) async fn commit_context_mutation_transaction_impl(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: &crate::context_store::ContextMutationPlan,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, Box<dyn std::error::Error + Send + Sync>> {
        mutation_plan.validate_shape()?;
        if mutation_plan.next_revision != mutation_plan.expected_revision.saturating_add(1)
            || next_state.version != mutation_plan.next_revision
            || event.payload.get("context_id").and_then(JsonValue::as_str)
                != Some(mutation_plan.context_id.as_str())
        {
            return Err("native Context Mutation revision or Event route differs".into());
        }

        let now_instant = Utc::now();
        let now = now_instant.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.begin_context_write_transaction().await?;
        if mutation_plan.context_id.starts_with("fork-ctx-") {
            crate::memory::cognitive_branch::sqlite::authorized(&mut tx, &mutation_plan.context_id)
                .await?
                .ok_or("Branch unavailable")?;
        }
        let committed_head = match self
            .context_db
            .apply_mutation_plan_in_transaction(
                &mut tx,
                mutation_plan,
                next_state,
                next_commitment,
                &event.id,
                now_instant,
            )
            .await
        {
            Ok(head) => head,
            Err(crate::context_db::ContextDbError::Conflict { actual, .. }) => {
                tx.rollback().await?;
                return Ok(ContextStateCommit::Conflict {
                    current_revision: Some(actual),
                });
            }
            Err(error) => return Err(error.into()),
        };
        for update in attention_updates {
            update_attention_in_transaction(&mut tx, update).await?;
        }
        append_event_in_transaction(&mut tx, event).await?;
        mutate_session_projection_in_transaction(
            &mut tx,
            &mutation_plan.context_id,
            session_projection,
        )
        .await?;
        if !recall_documents.is_empty()
            && crate::context_db_fork::sqlite::is_fork(&mut tx, &mutation_plan.context_id).await?
        {
            crate::memory::fork_recall::sqlite::detach(
                &mut tx,
                &mutation_plan.context_id,
                recall_documents,
            )
            .await?;
        } else {
            for document in recall_documents {
                enqueue_recall_document_in_transaction(&mut tx, document).await?;
            }
        }
        if context_transaction_requires_snapshot(event, mutation_plan.next_revision) {
            let state_json = serde_json::to_string(
                &crate::context_db_fork::sqlite::checkpoint(
                    &mut tx,
                    &mutation_plan.context_id,
                    next_state,
                )
                .await?,
            )?;
            insert_mind_snapshot_in_transaction(
                &mut tx,
                &mutation_plan.context_id,
                mutation_plan.next_revision,
                &state_json,
                &mutation_plan.next_state_hash,
                &event.id,
                &now,
            )
            .await?;
        }
        tx.commit().await?;
        Ok(ContextStateCommit::Committed {
            head: committed_head,
        })
    }
}

impl SqliteStore {
    // Mirrors the ContextStore seed contract one-for-one at the SQL boundary.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::memory::sqlite) async fn commit_context_seed_transaction_impl(
        &self,
        event: &Event,
        target_context_id: &str,
        source_context_id: &str,
        source_version: u64,
        source_state_hash: &str,
        projection_kind: &str,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, Box<dyn std::error::Error + Send + Sync>> {
        if next_state.version != 0 || next_commitment.revision() != 0 {
            return Err("Seed Context revision 必须为 0".into());
        }
        if next_commitment.state_hash() != crate::context_store::context_state_hash(next_state)? {
            return Err("Seed Context commitment 与原生状态不一致".into());
        }
        if event.payload.get("context_id").and_then(JsonValue::as_str) != Some(target_context_id) {
            return Err("Seed Event 与目标 Context 的 context_id 不一致".into());
        }
        let source_version = i64::try_from(source_version)
            .map_err(|_| "Seed source version 超出 SQLite INTEGER 范围")?;
        let state_json = serde_json::to_string(next_state)?;
        let now_instant = Utc::now();
        let now = now_instant.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;

        let context =
            sqlx::query("UPDATE cognitive_contexts SET updated_at = updated_at WHERE id = ?")
                .bind(target_context_id)
                .execute(&mut *tx)
                .await?;
        if context.rows_affected() != 1 {
            return Err(format!("Context '{target_context_id}' 不存在").into());
        }
        let current = self
            .context_db
            .load_context_state_in_transaction(&mut tx, target_context_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Context '{}' 缺少待写入的初始 ContextDB Mind",
                    target_context_id
                )
            })?;
        if current.revision != 0 || current.head_event_id.is_some() {
            tx.rollback().await?;
            return Ok(ContextStateCommit::Conflict {
                current_revision: Some(current.revision),
            });
        }
        let committed = self
            .context_db
            .sync_context_state_in_transaction(
                &mut tx,
                target_context_id,
                next_state,
                next_commitment,
                Some(&event.id),
                now_instant,
            )
            .await?;
        let context = sqlx::query(
            r#"UPDATE cognitive_contexts
               SET seed_context_id = ?, seed_context_version = ?, seed_snapshot_hash = ?,
                   seed_projection = ?, updated_at = ?
               WHERE id = ? AND seed_context_id IS NULL"#,
        )
        .bind(source_context_id)
        .bind(source_version)
        .bind(source_state_hash)
        .bind(projection_kind)
        .bind(&now)
        .bind(target_context_id)
        .execute(&mut *tx)
        .await?;
        if context.rows_affected() != 1 {
            return Err("目标 Context 已存在 seed provenance，拒绝覆盖".into());
        }
        append_event_in_transaction(&mut tx, event).await?;
        for document in recall_documents {
            enqueue_recall_document_in_transaction(&mut tx, document).await?;
        }
        insert_mind_snapshot_in_transaction(
            &mut tx,
            target_context_id,
            0,
            &state_json,
            next_commitment.state_hash(),
            &event.id,
            &now,
        )
        .await?;
        tx.commit().await?;
        Ok(ContextStateCommit::Committed {
            head: crate::context_store::ContextStateHead {
                context_id: committed.context_id,
                revision: committed.revision,
                state_hash: committed.state_hash,
                head_event_id: committed.head_event_id,
                updated_at: committed.updated_at,
            },
        })
    }
}
