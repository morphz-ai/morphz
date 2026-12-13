use super::*;

impl PostgresStore {
    pub(super) async fn write_timer<'e>(
        executor: impl sqlx::Executor<'e, Database = sqlx::Postgres>,
        timer: &NewRuntimeTimer,
    ) -> Result<bool, StoreError> {
        if timer.id.trim().is_empty() || timer.owner_id.trim().is_empty() {
            return Err("Runtime Timer id/owner_id 不能为空".into());
        }
        let now = now_text();
        let written = sqlx::query(
            r#"INSERT INTO runtime_timers
               (id, generation, kind, owner_id, due_at, status, payload_json,
                created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $7)
               ON CONFLICT(id) DO UPDATE SET
                 generation = EXCLUDED.generation,
                 kind = EXCLUDED.kind,
                 owner_id = EXCLUDED.owner_id,
                 due_at = EXCLUDED.due_at,
                 status = 'pending',
                 payload_json = EXCLUDED.payload_json,
                 claimed_by = NULL,
                 claim_expires_at = NULL,
                 last_error = NULL,
                 updated_at = EXCLUDED.updated_at,
                 fired_at = NULL
               WHERE EXCLUDED.generation > runtime_timers.generation
                  OR (EXCLUDED.generation = runtime_timers.generation
                      AND runtime_timers.status = 'cancelled')"#,
        )
        .bind(&timer.id)
        .bind(i64::try_from(timer.generation)?)
        .bind(timer.kind.as_str())
        .bind(&timer.owner_id)
        .bind(
            timer
                .due_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .bind(&timer.payload)
        .bind(&now)
        .execute(executor)
        .await?;
        Ok(written.rows_affected() == 1)
    }
}

#[async_trait::async_trait]
impl TimerStore for PostgresStore {
    async fn upsert_runtime_timer(
        &self,
        timer: NewRuntimeTimer,
    ) -> Result<RuntimeTimerRecord, StoreError> {
        Self::write_timer(&self.pool, &timer).await?;
        self.get_runtime_timer(&timer.id)
            .await?
            .ok_or_else(|| format!("Runtime Timer '{}' upsert 后不存在", timer.id).into())
    }

    async fn get_runtime_timer(&self, id: &str) -> Result<Option<RuntimeTimerRecord>, StoreError> {
        sqlx::query("SELECT * FROM runtime_timers WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(timer_from_row)
            .transpose()
    }

    async fn list_runtime_timers(
        &self,
        status: Option<RuntimeTimerStatus>,
    ) -> Result<Vec<RuntimeTimerRecord>, StoreError> {
        let rows = if let Some(status) = status {
            sqlx::query("SELECT * FROM runtime_timers WHERE status = $1 ORDER BY due_at, id")
                .bind(status.as_str())
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query("SELECT * FROM runtime_timers ORDER BY due_at, id")
                .fetch_all(&self.pool)
                .await?
        };
        rows.iter().map(timer_from_row).collect()
    }

    async fn next_runtime_timer_due_at(&self) -> Result<Option<DateTime<Utc>>, StoreError> {
        let due_at = sqlx::query_scalar::<_, Option<String>>(
            r#"SELECT MIN(CASE WHEN status = 'pending' THEN due_at ELSE claim_expires_at END)
               FROM runtime_timers
               WHERE status = 'pending'
                  OR (status = 'claimed' AND claim_expires_at IS NOT NULL)"#,
        )
        .fetch_one(&self.pool)
        .await?;
        due_at.as_deref().map(parse_time).transpose()
    }

    async fn claim_due_runtime_timers(
        &self,
        now: DateTime<Utc>,
        claim_token: &str,
        claim_expires_at: DateTime<Utc>,
        limit: usize,
    ) -> Result<Vec<RuntimeTimerRecord>, StoreError> {
        if claim_token.trim().is_empty() {
            return Err("Runtime Timer claim token 不能为空".into());
        }
        if limit == 0 {
            return Ok(Vec::new());
        }
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let expires = claim_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // SKIP LOCKED is the cross-worker ownership boundary. Competing
        // workers never wait behind or double-claim the same timer row.
        let rows = sqlx::query(
            r#"WITH due AS (
                 SELECT id FROM runtime_timers
                 WHERE (status = 'pending' AND due_at <= $1)
                    OR (status = 'claimed' AND claim_expires_at <= $1)
                 ORDER BY CASE WHEN status = 'pending' THEN due_at ELSE claim_expires_at END, id
                 FOR UPDATE SKIP LOCKED
                 LIMIT $2
               )
               UPDATE runtime_timers timer
               SET status = 'claimed', claimed_by = $3,
                   claim_expires_at = $4, updated_at = $1
               FROM due
               WHERE timer.id = due.id
               RETURNING timer.*"#,
        )
        .bind(&now)
        .bind(i64::try_from(limit)?)
        .bind(claim_token)
        .bind(&expires)
        .fetch_all(&self.pool)
        .await?;
        let mut records = rows
            .iter()
            .map(timer_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        records.sort_by(|left, right| {
            left.due_at
                .cmp(&right.due_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records)
    }

    async fn complete_runtime_timer(
        &self,
        id: &str,
        generation: u64,
        claim_token: &str,
    ) -> Result<bool, StoreError> {
        let now = now_text();
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'fired', claimed_by = NULL, claim_expires_at = NULL,
                   last_error = NULL, updated_at = $1, fired_at = $1
               WHERE id = $2 AND generation = $3
                 AND status = 'claimed' AND claimed_by = $4"#,
        )
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(generation)?)
        .bind(claim_token)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    async fn retry_runtime_timer(
        &self,
        id: &str,
        generation: u64,
        claim_token: &str,
        due_at: DateTime<Utc>,
        error: Option<&str>,
    ) -> Result<bool, StoreError> {
        let error = error.map(|value| value.chars().take(10_000).collect::<String>());
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'pending', due_at = $1, claimed_by = NULL,
                   claim_expires_at = NULL, last_error = $2, updated_at = $3
               WHERE id = $4 AND generation = $5
                 AND status = 'claimed' AND claimed_by = $6"#,
        )
        .bind(due_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(error)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(generation)?)
        .bind(claim_token)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    async fn cancel_runtime_timer(&self, id: &str) -> Result<bool, StoreError> {
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'cancelled', claimed_by = NULL,
                   claim_expires_at = NULL, updated_at = $1
               WHERE id = $2 AND status = 'pending'"#,
        )
        .bind(now_text())
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}

#[async_trait::async_trait]
impl ContextStore for PostgresStore {
    async fn cognitive_capture_head(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
    ) -> Result<crate::context_store::ContextStateHead, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::postgres::head(&self.pool, scope).await
    }
    async fn commit_cognitive_snapshot(
        &self,
        prepared: &crate::memory::cognitive_snapshot::Prepared,
    ) -> Result<crate::memory::cognitive_snapshot::Snapshot, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::postgres::capture(&self.pool, prepared).await
    }
    async fn read_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        id: &str,
    ) -> Result<crate::memory::cognitive_snapshot::Snapshot, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::postgres::get(&self.pool, scope, id).await
    }
    async fn list_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        page: &crate::memory::cognitive_snapshot::Directory,
    ) -> Result<crate::memory::cognitive_snapshot::Page, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_snapshot::postgres::list(&self.pool, scope, page).await
    }
    async fn release_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        id: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::cognitive_snapshot::postgres::release(&self.pool, scope, id).await
    }

    async fn existing_cognitive_capture(
        &self,
        capture: &crate::memory::cognitive_snapshot::Capture,
    ) -> Result<
        Option<crate::memory::cognitive_snapshot::Receipt>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::cognitive_snapshot::postgres::existing(&self.pool, capture).await
    }

    async fn commission_cognitive_branch(
        &self,
        request: &crate::memory::cognitive_branch::Commission,
    ) -> Result<crate::memory::cognitive_branch::Handoff, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_branch::postgres::commission(&self.pool, request).await
    }
    async fn cognitive_branch_policy(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::memory::cognitive_branch::BranchPolicy>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::cognitive_branch::postgres::policy(&self.pool, context_id).await
    }

    async fn cognitive_branch_materials(
        &self,
        context_id: &str,
        ids: &[String],
    ) -> Result<Vec<(String, String)>, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::cognitive_branch::postgres::materials(&self.pool, context_id, ids).await
    }

    async fn register_fork_project(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        project: &crate::memory::fork_workspace::YaoProject,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::fork_workspace::postgres::register(&self.pool, scope, project).await
    }
    async fn revoke_fork_project(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        handle: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::fork_workspace::postgres::revoke(&self.pool, scope, handle).await
    }
    async fn operate_fork_workspace(
        &self,
        call: &crate::memory::fork_workspace::WorkspaceCall,
    ) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::fork_workspace::postgres::operate(&self.pool, call).await
    }

    async fn seed_delegated_context(
        &self,
        request: &crate::memory::cognitive_branch::DelegationSeed,
    ) -> Result<crate::context_store::ContextStateHead, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_branch::postgres::seed(&self.pool, request).await
    }

    async fn audit_cognitive_branch(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        request: &crate::memory::cognitive_branch::AuditRequest,
    ) -> Result<crate::memory::cognitive_branch::AuditPage, Box<dyn std::error::Error + Send + Sync>>
    {
        crate::memory::cognitive_branch::postgres::audit(&self.pool, scope, request).await
    }

    async fn end_branch_retention(
        &self,
        request: &crate::memory::cognitive_branch::EndRetention,
    ) -> Result<
        crate::memory::cognitive_branch::RetentionReceipt,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::cognitive_branch::postgres::collect_branch(&self.pool, request).await
    }

    async fn page_branch_recall(
        &self,
        request: &crate::memory::RecallDocumentSearchRequest,
        seek: Option<&crate::memory::cognitive_branch::BranchSeek>,
    ) -> Result<
        crate::memory::cognitive_branch::BranchMatches,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::fork_recall::postgres::branch_page(&self.pool, request, seek).await
    }

    async fn cognitive_dispatch_pending(
        &self,
        ctx: &str,
        session: &str,
        activation: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::cognitive_branch::postgres::pending_dispatch(
            &self.pool, ctx, session, activation,
        )
        .await
    }

    async fn get_context_state(
        &self,
        context_id: &str,
    ) -> Result<Option<ContextStateRecord>, StoreError> {
        Ok(self.context_db.load_context_state(context_id).await?)
    }

    async fn get_context_state_head(
        &self,
        context_id: &str,
    ) -> Result<Option<crate::context_store::ContextStateHead>, StoreError> {
        Ok(self.context_db.load_context_state_head(context_id).await?)
    }

    async fn get_context_frame_graph(
        &self,
        context_id: &str,
    ) -> Result<Option<crate::context_store::ContextFrameGraphRecord>, StoreError> {
        Ok(self.context_db.load_context_frame_graph(context_id).await?)
    }

    async fn list_context_state_summaries(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<ContextStateSummary>, StoreError> {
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
        crate::memory::mind_replay::postgres_step(&self.pool, context_id, after, through).await
    }

    async fn get_context_snapshot_at_or_before(
        &self,
        context_id: &str,
        revision: u64,
    ) -> Result<Option<MindSnapshotRecord>, StoreError> {
        let row = sqlx::query(
            r#"SELECT id, context_id, revision, state_json, state_hash,
                      head_event_id, created_at
               FROM mind_snapshots WHERE context_id = $1 AND revision <= $2
               ORDER BY revision DESC LIMIT 1"#,
        )
        .bind(context_id)
        .bind(i64::try_from(revision)?)
        .fetch_optional(&self.pool)
        .await?;
        let record = row
            .map(|row| -> Result<MindSnapshotRecord, StoreError> {
                Ok(MindSnapshotRecord {
                    id: row.get("id"),
                    context_id: row.get("context_id"),
                    revision: u64::try_from(row.get::<i64, _>("revision"))
                        .map_err(|_| "Context Snapshot revision 不能为负数")?,
                    state: row.get("state_json"),
                    state_hash: row.get("state_hash"),
                    head_event_id: row.get("head_event_id"),
                    created_at: parse_time(&row.get::<String, _>("created_at"))?,
                })
            })
            .transpose()?;
        Ok(crate::context_db_fork::postgres::expand(&self.pool, record).await?)
    }

    async fn initialize_context_state(
        &self,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateRecord, StoreError> {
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
    ) -> Result<ContextStateCommit, StoreError> {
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
    ) -> Result<ContextStateCommit, StoreError> {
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

impl PostgresStore {
    pub(in crate::memory::postgres) async fn initialize_context_state_impl(
        &self,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateRecord, StoreError> {
        if commitment.revision() != state.version
            || commitment.state_hash() != crate::context_store::context_state_hash(state)?
        {
            return Err("Context initialization commitment differs from its typed state".into());
        }
        let now = now_text();
        let now_instant = parse_time(&now)?;
        let mut tx = self.pool.begin().await?;
        let context = sqlx::query("SELECT id FROM cognitive_contexts WHERE id = $1 FOR UPDATE")
            .bind(context_id)
            .fetch_optional(&mut *tx)
            .await?;
        if context.is_none() {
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
                now_instant,
            )
            .await?;
        if !already_initialized {
            for document in recall_documents {
                enqueue_recall_document_in_tx(&mut tx, document).await?;
            }
        }
        tx.commit().await?;
        Ok(installed)
    }
}

impl PostgresStore {
    // Mirrors the ContextStore transactional contract one-for-one so no
    // mutation, session projection, or Recall input can be dropped in an
    // adapter-specific wrapper.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::memory::postgres) async fn commit_context_mutation_transaction_impl(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: &crate::context_store::ContextMutationPlan,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, StoreError> {
        mutation_plan
            .validate_shape()
            .map_err(|error| -> StoreError { error.into() })?;
        if mutation_plan.next_revision != mutation_plan.expected_revision.saturating_add(1)
            || next_state.version != mutation_plan.next_revision
            || event.payload.get("context_id").and_then(JsonValue::as_str)
                != Some(mutation_plan.context_id.as_str())
        {
            return Err("native Context Mutation revision or Event route differs".into());
        }

        let now = now_text();
        let now_instant = parse_time(&now)?;
        let mut tx = self.pool.begin().await?;
        if mutation_plan.context_id.starts_with("fork-ctx-") {
            crate::memory::cognitive_branch::postgres::authorized(
                &mut tx,
                &mutation_plan.context_id,
            )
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
            let changed = sqlx::query(
                r#"UPDATE sessions SET attention_state = $1,
                          attention_revision = attention_revision + 1,
                          attention_reason = $2, attention_changed_at = $3,
                          attention_event_id = $4, updated_at = $3
                   WHERE id = $5 AND context_id = $6 AND attention_revision = $7"#,
            )
            .bind(update.state.as_str())
            .bind(&update.reason)
            .bind(
                update
                    .changed_at
                    .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
            )
            .bind(&update.event_id)
            .bind(&update.session_id)
            .bind(&update.context_id)
            .bind(i64::try_from(update.expected_revision)?)
            .execute(&mut *tx)
            .await?;
            if changed.rows_affected() != 1 {
                return Err(format!(
                    "Session '{}' attention revision 冲突或 Context 不匹配",
                    update.session_id
                )
                .into());
            }
        }
        append_event_in_tx(&mut tx, event).await?;
        mutate_session_projection_in_tx(&mut tx, &mutation_plan.context_id, session_projection)
            .await?;
        if !recall_documents.is_empty()
            && crate::context_db_fork::postgres::is_fork(&mut tx, &mutation_plan.context_id).await?
        {
            crate::memory::fork_recall::postgres::detach(
                &mut tx,
                &mutation_plan.context_id,
                recall_documents,
            )
            .await?;
        } else {
            for document in recall_documents {
                enqueue_recall_document_in_tx(&mut tx, document).await?;
            }
        }
        if requires_snapshot(event, mutation_plan.next_revision) {
            let state_json = crate::context_db_fork::postgres::checkpoint(
                &mut tx,
                &mutation_plan.context_id,
                next_state,
            )
            .await?;
            insert_snapshot_in_tx(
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

impl PostgresStore {
    // Mirrors the ContextStore seed contract one-for-one at the SQL boundary.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::memory::postgres) async fn commit_context_seed_transaction_impl(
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
    ) -> Result<ContextStateCommit, StoreError> {
        if next_state.version != 0 || next_commitment.revision() != 0 {
            return Err("Seed Context revision 必须为 0".into());
        }
        if next_commitment.state_hash() != crate::context_store::context_state_hash(next_state)? {
            return Err("Seed Context commitment 与原生状态不一致".into());
        }
        if event.payload.get("context_id").and_then(JsonValue::as_str) != Some(target_context_id) {
            return Err("Seed Event 与目标 Context 的 context_id 不一致".into());
        }
        let state_value = serde_json::to_value(next_state)?;
        let now = now_text();
        let now_instant = parse_time(&now)?;
        let mut tx = self.pool.begin().await?;
        let context = sqlx::query("SELECT id FROM cognitive_contexts WHERE id = $1 FOR UPDATE")
            .bind(target_context_id)
            .fetch_optional(&mut *tx)
            .await?;
        if context.is_none() {
            return Err(format!("Context '{target_context_id}' 不存在").into());
        }
        let current = self
            .context_db
            .load_context_state_in_transaction(&mut tx, target_context_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Context '{}' 缺少待写入的初始 PostgreSQL ContextDB Mind",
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
               SET seed_context_id = $1, seed_context_version = $2,
                   seed_snapshot_hash = $3, seed_projection = $4, updated_at = $5
               WHERE id = $6 AND seed_context_id IS NULL"#,
        )
        .bind(source_context_id)
        .bind(i64::try_from(source_version)?)
        .bind(source_state_hash)
        .bind(projection_kind)
        .bind(&now)
        .bind(target_context_id)
        .execute(&mut *tx)
        .await?;
        if context.rows_affected() != 1 {
            return Err("目标 Context 已存在 seed provenance，拒绝覆盖".into());
        }
        append_event_in_tx(&mut tx, event).await?;
        for document in recall_documents {
            enqueue_recall_document_in_tx(&mut tx, document).await?;
        }
        insert_snapshot_in_tx(
            &mut tx,
            target_context_id,
            0,
            &state_value,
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
