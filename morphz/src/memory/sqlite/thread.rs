use super::*;

#[async_trait::async_trait]
impl ThreadStore for SqliteStore {
    async fn scheduler_authority_page(
        &self,
        request: &crate::memory::audit_page::AuditQuery,
    ) -> Result<crate::memory::audit_page::AuditPage, Box<dyn std::error::Error + Send + Sync>>
    {
        use crate::memory::audit_page::{AuditPage, AuditSource};
        let mut query = crate::memory::audit_page::audit_query!(sqlx::Sqlite, request)?;
        let rows = query.build().fetch_all(&self.pool).await?;
        let limit = request.limit.clamp(1, 200);
        let mut page = AuditPage {
            has_more: rows.len() > limit,
            ..Default::default()
        };
        for row in rows.iter().take(limit) {
            crate::memory::audit_page::authority_row!(row, request.source, page.facts)?;
            if request.source == AuditSource::Activations {
                page.activations.push(thread_activation_from_row(row)?);
            }
        }
        if page.has_more {
            page.next_id = rows.get(limit - 1).map(|row| row.get("id"));
        }
        Ok(page)
    }
    async fn scheduler_authority_witnesses(
        &self,
        context: &str,
        kind: crate::memory::audit_page::AuditWitness,
        ids: &[String],
    ) -> Result<Vec<(String, u64)>, Box<dyn std::error::Error + Send + Sync>> {
        if ids.len() > 200 {
            return Err("authority witness scope exceeds 200".into());
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = crate::memory::audit_page::witness_query!(sqlx::Sqlite, context, kind, ids);
        let mut result = Vec::new();
        for row in query.build().fetch_all(&self.pool).await? {
            result.push((
                row.get("id"),
                u64::try_from(row.get::<i64, _>("generation"))?,
            ));
        }
        Ok(result)
    }
    async fn scheduler_primary_choices(
        &self,
        context: &str,
        owners: &[(String, u64)],
    ) -> Result<Vec<(String, u64, String)>, Box<dyn std::error::Error + Send + Sync>> {
        if owners.len() > 200 {
            return Err("primary choice scope exceeds 200".into());
        }
        let mut result = Vec::new();
        for chunk in owners.chunks(50) {
            let mut query = crate::memory::audit_page::primary_query!(sqlx::Sqlite, context, chunk);
            for row in query.build().fetch_all(&self.pool).await? {
                if let Some(id) = row.get::<Option<String>, _>("preserved_id") {
                    result.push((
                        row.get("id"),
                        u64::try_from(row.get::<i64, _>("generation"))?,
                        id,
                    ));
                }
            }
        }
        Ok(result)
    }
    async fn scheduler_invalid_group_dependency(
        &self,
        context: &str,
        owner: &str,
        id: &str,
    ) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
        if !["objective", "thread"].contains(&owner) {
            return Err("invalid dependency owner".into());
        }
        let mut q = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT d.id FROM scheduler_dependencies d WHERE d.owner_kind=",
        );
        q.push_bind(owner.to_owned()).push(" AND d.owner_id=").push_bind(id.to_owned()).push(" AND d.status='pending' AND d.dependency_kind='thread_group' AND EXISTS(SELECT 1 FROM ").push(if owner=="objective"{"objectives"}else{"threads"}).push(" p WHERE p.id=d.owner_id AND p.context_id=").push_bind(context.to_owned()).push(") AND EXISTS(SELECT 1 FROM thread_groups g WHERE g.id=d.dependency_id AND g.status IN ('satisfied','failed','cancelled')) ORDER BY d.id LIMIT 1");
        Ok(q.build()
            .fetch_optional(&self.pool)
            .await?
            .map(|r| r.get("id")))
    }
    async fn scheduler_dependency_targets(
        &self,
        context: &str,
        owner: &str,
        id: &str,
        after: &str,
    ) -> Result<
        Vec<crate::memory::audit_page::DependencyTarget>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        if !["thread", "objective"].contains(&owner) || id.len() > 512 || after.len() > 512 {
            return Err("invalid dependency audit scope".into());
        }
        let mut query =
            crate::memory::audit_page::dependency_query!(sqlx::Sqlite, context, owner, id, after);
        Ok(query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(|row| crate::memory::audit_page::DependencyTarget {
                id: row.get("id"),
                target: row.get("dependency_id"),
            })
            .collect())
    }
    async fn scheduler_dependency_heads(
        &self,
        context: &str,
        owners: &[(String, String, u64, u64)],
    ) -> Result<
        Vec<crate::memory::dependency_head::DependencyHead>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        if owners.len() > 200
            || owners.iter().any(|(kind, id, gen, rev)| {
                !["objective", "thread"].contains(&kind.as_str())
                    || id.is_empty()
                    || id.len() > 512
                    || *gen == 0
                    || *rev == 0
            })
        {
            return Err("invalid dependency header scope".into());
        }
        let mut result = Vec::new();
        for chunk in owners.chunks(8) {
            let mut query = crate::memory::dependency_head::dependency_head_query!(
                sqlx::Sqlite,
                context,
                chunk
            );
            let rows = query.build().fetch_all(&self.pool).await?;
            let mut query = crate::memory::dependency_head::dependency_identity_query!(
                sqlx::Sqlite,
                context,
                chunk
            );
            let identities = query.build().fetch_all(&self.pool).await?;
            result.extend(crate::memory::dependency_head::collect_dependency_heads!(
                rows, identities
            ));
        }
        Ok(result)
    }
    async fn thread_wait_heads(
        &self,
        context: &str,
        owners: &[(String, u64, u64)],
    ) -> Result<
        Vec<crate::memory::wait_head::ThreadWaitHead>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        if owners.len() > 100 {
            return Err("wait head scope exceeds 100".into());
        }
        let mut result = Vec::new();
        for chunk in owners.chunks(8) {
            let mut query =
                crate::memory::wait_head::wait_head_query!(sqlx::Sqlite, context, chunk);
            let rows = query.build().fetch_all(&self.pool).await?;
            result.extend(crate::memory::wait_head::collect_wait_heads!(rows, chunk));
        }
        Ok(result)
    }
    async fn read_thread_inspection_page(
        &self,
        thread: &ThreadRecord,
        request: &crate::memory::inspection_page::ThreadInspectionQuery,
    ) -> Result<
        crate::memory::inspection_page::ThreadInspectionPage,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        use crate::memory::inspection_page::{ThreadInspectionKind as K, ThreadInspectionPage};
        let mut query =
            crate::memory::inspection_page::inspection_query!(sqlx::Sqlite, thread, request)?;
        let mut rows = query.build().fetch_all(&self.pool).await?;
        let has_more = rows.len() > request.page_limit();
        rows.truncate(request.page_limit());
        let next_cursor = if has_more {
            rows.last().map(|row| {
                request.cursor_for(&thread.id, row.get("inspection_clock"), row.get("id"))
            })
        } else {
            None
        };
        let mut page = ThreadInspectionPage {
            has_more,
            next_cursor,
            ..Default::default()
        };
        match request.kind {
            K::Dependencies => {
                page.dependencies = rows
                    .iter()
                    .map(scheduler_dependency_from_row)
                    .collect::<Result<Vec<_>, _>>()?;
            }
            K::ModelEvents => return Err("Model Events use the bounded Event store".into()),
            K::Activations => {
                page.activations = rows
                    .iter()
                    .map(thread_activation_from_row)
                    .collect::<Result<Vec<_>, _>>()?
            }
            K::Jobs => {
                page.jobs = rows
                    .iter()
                    .map(execution_job_from_row)
                    .collect::<Result<Vec<_>, _>>()?
            }
            K::PendingSignals | K::ActivationSignals => {
                page.signals = rows
                    .iter()
                    .map(thread_signal_from_row)
                    .collect::<Result<Vec<_>, _>>()?
            }
            K::Schedules => {
                page.schedules = rows
                    .iter()
                    .map(schedule_from_row)
                    .collect::<Result<Vec<_>, _>>()?
            }
        }
        Ok(page)
    }
    async fn recovery_owned_threads(
        &self,
        context_id: &str,
        thread_ids: &[String],
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        if thread_ids.len() > 200 || context_id.is_empty() {
            return Err("invalid recovery ownership page".into());
        }
        let mut query =
            crate::memory::recovery::owned_threads_query!(sqlx::Sqlite, context_id, thread_ids);
        Ok(query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(|row| row.get("id"))
            .collect())
    }
    async fn read_scheduler_recovery_page(
        &self,
        source: crate::memory::SchedulerRecoverySource,
        context_id: &str,
        after: &str,
        limit: usize,
    ) -> Result<
        Vec<crate::memory::SchedulerRecoveryLocator>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        if context_id.is_empty() || after.len() > 512 {
            return Err("invalid scheduler recovery scope".into());
        }
        let mut query = crate::memory::recovery::scheduler_query!(
            sqlx::Sqlite,
            source,
            context_id,
            after,
            limit
        );
        let rows = query.build().fetch_all(&self.pool).await?;
        Ok(rows
            .iter()
            .map(|row| crate::memory::SchedulerRecoveryLocator {
                cursor_id: row.get("cursor_id"),
                context_id: row.get("context_id"),
                entity_id: row.get("entity_id"),
                event_id: row.get("event_id"),
            })
            .collect())
    }
    async fn read_transfer_projection_recovery_page(
        &self,
        source: crate::memory::TransferProjectionSource,
        after: &str,
        limit: usize,
    ) -> Result<
        Vec<crate::memory::TransferProjectionCandidate>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        let mut query =
            crate::memory::recovery::transfer_query!(sqlx::Sqlite, source, after, limit, false);
        let rows = query.build().fetch_all(&self.pool).await?;
        Ok(rows
            .iter()
            .map(|row| crate::memory::TransferProjectionCandidate {
                cursor_id: row.get("cursor_id"),
                thread_id: row.get("thread_id"),
                job_id: row.get("job_id"),
            })
            .collect())
    }
    async fn thread_activity_flags(
        &self,
        context_id: &str,
        thread_ids: &[String],
    ) -> Result<Vec<crate::memory::ThreadActivityFlags>, Box<dyn std::error::Error + Send + Sync>>
    {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        if thread_ids.len() > 100 {
            return Err("Thread activity scope exceeds 100".into());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            r#"SELECT t.id,
            (SELECT substr(s.intent,1,1000) FROM schedules s WHERE s.thread_id=t.id ORDER BY COALESCE(s.not_before,s.created_at),s.id LIMIT 1) AS schedule_intent,
            (EXISTS(SELECT 1 FROM thread_activations a WHERE a.context_id=t.context_id AND a.root_turn_id=t.root_turn_id AND a.status='running')
             OR EXISTS(SELECT 1 FROM execution_jobs j WHERE j.thread_id=t.id AND j.status='running')) AS running,
            (EXISTS(SELECT 1 FROM thread_activations a WHERE a.context_id=t.context_id AND a.root_turn_id=t.root_turn_id AND a.status='queued')
             OR EXISTS(SELECT 1 FROM execution_jobs j WHERE j.thread_id=t.id AND j.status='queued')
             OR EXISTS(SELECT 1 FROM thread_signals s WHERE s.thread_id=t.id AND s.status='pending')) AS runnable,
            (EXISTS(SELECT 1 FROM scheduler_dependencies d WHERE d.owner_kind='thread' AND d.owner_id=t.id AND d.owner_generation=t.generation AND d.required=TRUE AND d.status='pending')
             OR EXISTS(SELECT 1 FROM execution_jobs j WHERE j.thread_id=t.id AND j.status='waiting_approval')
             OR EXISTS(SELECT 1 FROM schedules s WHERE s.thread_id=t.id AND s.status IN ('queued','paused'))
             OR EXISTS(SELECT 1 FROM thread_groups g WHERE g.supervisor_kind='thread' AND g.supervisor_id=t.id AND g.status='open' AND g.context_id=t.context_id AND g.session_id=t.session_id AND g.generation=t.generation)
             OR EXISTS(SELECT 1 FROM runtime_timers rt WHERE rt.id='thread-wait:'||t.id AND rt.kind='thread_wait' AND rt.owner_id=t.id AND rt.status='pending' AND rt.due_at IS NOT NULL AND COALESCE(json_extract(rt.payload_json,'$.context_id'),'')=t.context_id AND COALESCE(json_extract(rt.payload_json,'$.session_id'),'')=t.session_id AND (json_extract(rt.payload_json,'$.thread_generation') IS NULL OR CAST(json_extract(rt.payload_json,'$.thread_generation') AS INTEGER)=t.generation))) AS waiting,
            (SELECT COUNT(*) FROM execution_jobs j WHERE j.context_id=t.context_id AND j.thread_id=t.id) AS job_count, "#,
        );
        query
            .push(crate::memory::job_header::LATEST_EXECUTION_TARGET)
            .push(" AS latest_job_target_id FROM threads t WHERE t.context_id=");
        query.push_bind(context_id).push(" AND t.id IN (");
        let mut ids = query.separated(", ");
        for id in thread_ids {
            ids.push_bind(id);
        }
        ids.push_unseparated(")");
        let rows = query.build().fetch_all(&self.pool).await?;
        Ok(rows
            .iter()
            .map(|row| crate::memory::ThreadActivityFlags {
                thread_id: row.get("id"),
                running: row.get("running"),
                runnable: row.get("runnable"),
                waiting: row.get("waiting"),
                job_count: usize::try_from(row.get::<i64, _>("job_count")).unwrap_or(0),
                schedule_intent: row.get("schedule_intent"),
                latest_job_target_id: row.get("latest_job_target_id"),
            })
            .collect())
    }
    async fn ensure_thread(
        &self,
        thread: NewThread,
    ) -> Result<ThreadRecord, Box<dyn std::error::Error + Send + Sync>> {
        thread.supervision.validate(thread.kind)?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let completion_contract_json =
            serde_json::to_string(&thread.supervision.completion_contract)?;
        sqlx::query(
            r#"INSERT OR IGNORE INTO threads
               (response_annotations, model_alias, reasoning_effort, id, revision, agent_id, context_id, session_id, initiating_principal_id, root_turn_id,
                kind, status, executor_kind, executor_id, target_id,
                lifetime, supervisor_kind, supervisor_id, supervision_generation,
                origin_evaluation_id, parent_thread_id, thread_group_id, completion_contract_json,
                delivery_status, created_at, updated_at)
               VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', ?, ?)"#,
        )
        .bind(thread.response_annotations.as_str())
        .bind(&thread.model_alias)
        .bind(&thread.reasoning_effort)
        .bind(&thread.id)
        .bind(&thread.agent_id)
        .bind(&thread.context_id)
        .bind(&thread.session_id)
        .bind(&thread.initiating_principal_id)
        .bind(&thread.root_turn_id)
        .bind(thread.kind.as_str())
        .bind(&thread.executor_kind)
        .bind(&thread.executor_id)
        .bind(&thread.target_id)
        .bind(thread.supervision.lifetime.as_str())
        .bind(thread.supervision.supervisor_kind.as_str())
        .bind(&thread.supervision.supervisor_id)
        .bind(i64::try_from(thread.supervision.generation)?)
        .bind(&thread.supervision.origin_evaluation_id)
        .bind(&thread.supervision.parent_thread_id)
        .bind(&thread.supervision.thread_group_id)
        .bind(&completion_contract_json)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        let row = sqlx::query("SELECT * FROM threads WHERE root_turn_id = ?")
            .bind(&thread.root_turn_id)
            .fetch_one(&self.pool)
            .await?;
        let mut existing = thread_from_row(&row)?;
        // Validate the immutable route before legacy Principal backfill. A
        // rejected protocol/route must not silently change authoring scope.
        if existing.context_id != thread.context_id
            || existing.response_annotations != thread.response_annotations
            || existing.session_id != thread.session_id
            || existing.agent_id != thread.agent_id
        {
            return Err(format!("Root Turn '{}' 已被不同 Thread 占用", thread.root_turn_id).into());
        }
        if existing.kind != thread.kind || existing.supervision != thread.supervision {
            return Err(format!("Root Turn '{}' 已被不同监督契约占用", thread.root_turn_id).into());
        }
        if existing.initiating_principal_id.is_none() && thread.initiating_principal_id.is_some() {
            sqlx::query(
                "UPDATE threads SET initiating_principal_id = ? WHERE id = ? AND initiating_principal_id IS NULL",
            )
            .bind(&thread.initiating_principal_id)
            .bind(&existing.id)
            .execute(&self.pool)
            .await?;
            existing.initiating_principal_id = self
                .get_thread(&existing.id)
                .await?
                .and_then(|record| record.initiating_principal_id);
        }
        if thread.initiating_principal_id.is_some()
            && existing.initiating_principal_id != thread.initiating_principal_id
        {
            return Err(format!(
                "Root Turn '{}' 的 initiating Principal 不一致",
                thread.root_turn_id
            )
            .into());
        }
        Ok(existing)
    }

    async fn get_thread(
        &self,
        id: &str,
    ) -> Result<Option<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM threads WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(thread_from_row)
            .transpose()
    }

    async fn get_thread_by_root(
        &self,
        root_turn_id: &str,
    ) -> Result<Option<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM threads WHERE root_turn_id = ?")
            .bind(root_turn_id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(thread_from_row)
            .transpose()
    }

    async fn session_file_source_target(
        &self,
        scope: &crate::memory::SessionFileSourceScope<'_>,
    ) -> Result<Option<(String, Option<String>)>, Box<dyn std::error::Error + Send + Sync>> {
        if scope.thread_id.is_none() && scope.root_turn_id.is_none() {
            return Err("file source lookup requires an exact Thread or root".into());
        }
        Ok(
            crate::memory::thread_sources::file_source_query!(sqlx::Sqlite, scope)
                .build_query_as()
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    async fn read_thread_family_bounded(
        &self,
        context_id: &str,
        session_id: &str,
        thread_id: &str,
        limit: usize,
    ) -> Result<Option<crate::memory::ThreadFamilyRead>, Box<dyn std::error::Error + Send + Sync>>
    {
        if !(1..=64).contains(&limit) {
            return Err("Thread family limit must be between 1 and 64".into());
        }
        // SQLite's deferred read transaction pins the WAL snapshot at this
        // first SELECT. No writes or compatibility migrations occur here.
        let mut tx = self.pool.begin().await?;
        let row =
            sqlx::query(&format!("SELECT {} FROM threads source WHERE source.id = ? AND source.context_id = ? AND source.session_id = ?",crate::memory::activity_page::metadata_columns(crate::memory::activity_page::ActivityCollection::Threads,false)))
                .bind(thread_id)
                .bind(context_id)
                .bind(session_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let mut threads = vec![thread_from_row(&row)?];
        let mut seen = HashSet::from([thread_id.to_string()]);
        let mut offset = 0;
        while offset < threads.len() {
            // Even when exactly limit nodes have been returned, every pending
            // node must be probed with LIMIT 1 to prove its children are empty.
            let remaining = limit + 1 - threads.len();
            let parent_id = threads[offset].id.clone();
            let rows = sqlx::query(&format!("SELECT {} FROM threads source WHERE source.context_id = ? AND source.session_id = ? AND source.parent_thread_id = ? ORDER BY source.created_at, source.id LIMIT ?",crate::memory::activity_page::metadata_columns(crate::memory::activity_page::ActivityCollection::Threads,false)))
                .bind(context_id).bind(session_id).bind(&parent_id).bind(remaining as i64)
                .fetch_all(&mut *tx).await?;
            for row in rows {
                let child = thread_from_row(&row)?;
                if !seen.insert(child.id.clone()) {
                    return Err("Thread family contains a parent cycle".into());
                }
                threads.push(child);
                if threads.len() > limit {
                    threads.truncate(limit);
                    tx.commit().await?;
                    return Ok(Some(crate::memory::ThreadFamilyRead {
                        threads,
                        has_more: true,
                    }));
                }
            }
            offset += 1;
        }
        tx.commit().await?;
        Ok(Some(crate::memory::ThreadFamilyRead {
            threads,
            has_more: false,
        }))
    }

    async fn read_thread_headers(
        &self,
        context: &str,
        ids: &[String],
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if ids.len() > 200 || ids.iter().any(|id| id.is_empty() || id.len() > 512) {
            return Err("invalid Thread metadata points".into());
        }
        let mut records = Vec::new();
        for ids in ids.chunks(50) {
            let mut q = sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT ");
            q.push(crate::memory::activity_page::metadata_columns(
                crate::memory::activity_page::ActivityCollection::Threads,
                false,
            ))
            .push(" FROM threads source WHERE source.context_id=")
            .push_bind(context.to_owned())
            .push(" AND source.id IN (");
            {
                let mut values = q.separated(",");
                for id in ids {
                    values.push_bind(id.clone());
                }
            }
            q.push(")");
            records.extend(
                q.build()
                    .fetch_all(&self.pool)
                    .await?
                    .iter()
                    .map(thread_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        Ok(records)
    }
    async fn list_threads_by_ids(
        &self,
        context_id: &str,
        thread_ids: &[String],
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for thread_ids in thread_ids.chunks(500) {
            let mut query =
                QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM threads WHERE context_id = ");
            query.push_bind(context_id).push(" AND id IN (");
            {
                let mut values = query.separated(", ");
                for thread_id in thread_ids {
                    values.push_bind(thread_id);
                }
            }
            query.push(") ORDER BY created_at, id");
            records.extend(
                query
                    .build()
                    .fetch_all(&self.pool)
                    .await?
                    .iter()
                    .map(thread_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        records.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records)
    }

    async fn list_threads_by_roots(
        &self,
        context_id: &str,
        root_turn_ids: &[String],
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for root_turn_ids in root_turn_ids.chunks(500) {
            let mut query =
                QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM threads WHERE context_id = ");
            query.push_bind(context_id).push(" AND root_turn_id IN (");
            {
                let mut values = query.separated(", ");
                for root_turn_id in root_turn_ids {
                    values.push_bind(root_turn_id);
                }
            }
            query.push(") ORDER BY created_at, id");
            records.extend(
                query
                    .build()
                    .fetch_all(&self.pool)
                    .await?
                    .iter()
                    .map(thread_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        records.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records)
    }

    async fn cancellation_thread_page(
        &self,
        context: &str,
        session: &str,
        through: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::product_page::CancellationLocator>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        use crate::memory::product_page::*;
        let page = ReadPage::new(
            serde_json::to_string(&("cancel", context, session, through))?,
            cursor.map(str::to_owned),
            limit,
        );
        let mut query = cancellation_query!(sqlx::Sqlite, context, session, through, &page)?;
        let records = query
            .build()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| -> Result<_, Error> {
                Ok(CancellationLocator {
                    id: row.try_get("id")?,
                    revision: u64::try_from(row.try_get::<i64, _>("revision")?)?,
                    created_at: row.try_get("created_at")?,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        page.finish(records, |row| (row.created_at.clone(), row.id.clone()))
    }

    async fn list_context_threads(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if include_terminal {
            sqlx::query("SELECT * FROM threads WHERE context_id = ? ORDER BY created_at, id")
                .bind(context_id)
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query("SELECT * FROM threads WHERE context_id = ? AND status = 'open' ORDER BY created_at, id")
                .bind(context_id)
                .fetch_all(&self.pool)
                .await?
        };
        rows.iter().map(thread_from_row).collect()
    }

    async fn list_session_threads(
        &self,
        context_id: &str,
        session_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if include_terminal {
            sqlx::query(
                "SELECT * FROM threads WHERE context_id = ? AND session_id = ? ORDER BY created_at, id",
            )
            .bind(context_id)
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT * FROM threads WHERE context_id = ? AND session_id = ? AND status = 'open' ORDER BY created_at, id",
            )
            .bind(context_id)
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?
        };
        rows.iter().map(thread_from_row).collect()
    }

    async fn list_context_threads_bounded(
        &self,
        context_id: &str,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = if include_terminal {
            sqlx::query(
                "SELECT * FROM threads WHERE context_id = ? ORDER BY updated_at DESC, id LIMIT ?",
            )
            .bind(context_id)
            .bind(i64::try_from(limit)?)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT * FROM threads WHERE context_id = ? AND status = 'open' ORDER BY updated_at DESC, id LIMIT ?",
            )
            .bind(context_id)
            .bind(i64::try_from(limit)?)
            .fetch_all(&self.pool)
            .await?
        };
        rows.iter().map(thread_from_row).collect()
    }

    async fn count_context_open_threads(
        &self,
        context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        Ok(usize::try_from(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM threads WHERE context_id = ? AND status = 'open'",
            )
            .bind(context_id)
            .fetch_one(&self.pool)
            .await?,
        )?)
    }

    async fn read_activity_page(
        &self,
        request: &crate::memory::activity_page::ActivityPageQuery,
    ) -> Result<crate::memory::activity_page::ActivityPage, Box<dyn std::error::Error + Send + Sync>>
    {
        use crate::memory::activity_page::{ActivityCollection as K, ActivityPage};
        let mut query = crate::memory::activity_page::activity_page_query!(sqlx::Sqlite, request)?;
        let rows = query.build().fetch_all(&self.pool).await?;
        let limit = request.limit();
        let has_more = rows.len() > limit;
        let next_cursor = if has_more {
            rows.get(limit - 1).map(|row| {
                request.cursor_for(
                    row.get("updated_at"),
                    row.get("id"),
                    if request.collection == K::Schedules {
                        row.get("directory_bucket")
                    } else {
                        0
                    },
                )
            })
        } else {
            None
        };
        let mut page = ActivityPage {
            has_more,
            next_cursor,
            ..Default::default()
        };
        for row in rows.iter().take(limit) {
            match request.collection {
                K::Threads => page.threads.push(thread_from_row(row)?),
                K::Objectives => page.objectives.push(objective_from_row(row)?),
                K::Schedules => page.schedules.push(schedule_from_row(row)?),
            }
        }
        Ok(page)
    }
    async fn read_terminal_thread_page(
        &self,
        context_id: &str,
        cursor: Option<String>,
        limit: usize,
        metadata_only: bool,
        kind: Option<ThreadKind>,
    ) -> Result<
        crate::memory::directory::CursorPage<ThreadRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        use crate::memory::directory::{CursorPage, DirectoryCursor};
        let limit = limit.clamp(1, 200);
        let mut query = crate::memory::directory::terminal_thread_query!(
            sqlx::Sqlite,
            context_id,
            cursor,
            limit,
            metadata_only,
            kind
        )?;
        let rows = query.build().fetch_all(&self.pool).await?;
        let has_more = rows.len() > limit;
        let next_cursor = if has_more {
            rows.get(limit - 1).map(|row| {
                DirectoryCursor {
                    sort_at: row.get("updated_at"),
                    id: row.get("id"),
                }
                .encode()
            })
        } else {
            None
        };
        let items = rows
            .iter()
            .take(limit)
            .map(thread_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(CursorPage {
            items,
            has_more,
            next_cursor,
        })
    }

    async fn list_recent_terminal_threads(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(limit).map_err(|_| "Thread 查询上限超出 SQLite INTEGER 范围")?;
        let rows = sqlx::query(
            r#"SELECT * FROM threads
               WHERE context_id = ? AND status IN ('completed', 'failed', 'cancelled')
               ORDER BY updated_at DESC, id
               LIMIT ?"#,
        )
        .bind(context_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_from_row).collect()
    }

    async fn list_open_threads(
        &self,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(limit).map_err(|_| "Thread 查询上限超出 SQLite INTEGER 范围")?;
        let rows = sqlx::query(
            r#"SELECT *
               FROM threads
               WHERE status = 'open'
               ORDER BY updated_at DESC, id
               LIMIT ?"#,
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_from_row).collect()
    }

    async fn list_open_threads_for_contexts(
        &self,
        context_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if context_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut query =
            QueryBuilder::new("SELECT * FROM threads WHERE status = 'open' AND context_id IN (");
        let mut separated = query.separated(", ");
        for context_id in context_ids {
            separated.push_bind(context_id);
        }
        separated.push_unseparated(") ORDER BY updated_at DESC, id LIMIT ");
        query.push_bind(i64::try_from(limit)?);
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(thread_from_row)
            .collect()
    }

    async fn list_session_delivery_threads(
        &self,
        session_id: &str,
        include_deferred: bool,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(limit).map_err(|_| "Delivery Thread 查询上限超出范围")?;
        let rows = if include_deferred {
            sqlx::query(
                r#"SELECT * FROM threads WHERE session_id = ?
                   AND delivery_status IN ('pending', 'deferred')
                   ORDER BY CASE delivery_status WHEN 'pending' THEN 0 ELSE 1 END,
                            updated_at, id
                   LIMIT ?"#,
            )
            .bind(session_id)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT * FROM threads WHERE session_id = ? AND delivery_status = 'pending' ORDER BY updated_at, id LIMIT ?",
            )
            .bind(session_id)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
        };
        rows.iter().map(thread_from_row).collect()
    }

    async fn list_pending_delivery_sessions(
        &self,
        limit: usize,
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        Ok(sqlx::query_scalar::<_, String>(
            r#"SELECT DISTINCT pending.session_id
               FROM threads AS pending
               WHERE pending.delivery_status = 'pending'
                 AND NOT EXISTS (
                   SELECT 1
                   FROM threads AS delivery
                   WHERE delivery.session_id = pending.session_id
                     AND delivery.kind = 'delivery'
                     AND delivery.status NOT IN ('completed', 'failed', 'cancelled')
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM runtime_timers AS timer
                   WHERE timer.kind = 'delivery_flush'
                     AND timer.owner_id = pending.session_id
                     AND timer.status IN ('pending', 'claimed')
                 )
               ORDER BY pending.session_id
               LIMIT ?"#,
        )
        .bind(i64::try_from(limit).map_err(|_| "Delivery Session 查询上限超出范围")?)
        .fetch_all(&self.pool)
        .await?)
    }

    async fn arm_delivery_flush_timer(
        &self,
        timer_id: &str,
        session_id: &str,
        merge_window_secs: u64,
        max_wait_secs: u64,
        snapshot_max_items: usize,
    ) -> Result<Option<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if timer_id.trim().is_empty() || session_id.trim().is_empty() {
            return Err("Delivery Flush timer_id/session_id 不能为空".into());
        }
        if merge_window_secs == 0 || max_wait_secs == 0 || snapshot_max_items == 0 {
            return Err(
                "Delivery Flush merge_window/max_wait/snapshot_max_items 必须大于 0".into(),
            );
        }
        let merge_window = chrono::Duration::seconds(
            i64::try_from(merge_window_secs).map_err(|_| "Delivery Flush merge_window 超出范围")?,
        );
        let max_wait = chrono::Duration::seconds(
            i64::try_from(max_wait_secs).map_err(|_| "Delivery Flush max_wait 超出范围")?,
        );

        // BEGIN IMMEDIATE serializes the aggregate read with the generation
        // bump. Two results completing concurrently can therefore never let
        // an older aggregate overwrite a newer due time. Keep the command in
        // SQLx's RAII Transaction rather than manually pairing BEGIN/ROLLBACK:
        // an Activation may be cancelled at any await point, and Transaction
        // Drop queues the rollback before returning the pooled connection.
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        let operation: Result<
            Option<RuntimeTimerRecord>,
            Box<dyn std::error::Error + Send + Sync>,
        > = async {
            let aggregate = sqlx::query(
                r#"SELECT MIN(updated_at) AS first_pending_at,
                          MAX(updated_at) AS latest_pending_at
                   FROM threads
                   WHERE session_id = ?
                     AND delivery_status = 'pending'"#,
            )
            .bind(session_id)
            .fetch_one(&mut *tx)
            .await?;
            let Some(first_pending_at) = aggregate.get::<Option<String>, _>("first_pending_at")
            else {
                return Ok(None);
            };
            let latest_pending_at = aggregate
                .get::<Option<String>, _>("latest_pending_at")
                .ok_or("Delivery Flush pending aggregate 缺少 latest_pending_at")?;
            let first_pending = parse_time(&first_pending_at);
            let latest_pending = parse_time(&latest_pending_at);
            let due_at = std::cmp::min(latest_pending + merge_window, first_pending + max_wait);
            let delivery_rows = sqlx::query(
                r#"SELECT id, result_event_id FROM threads WHERE session_id = ?
                   AND delivery_status IN ('pending', 'deferred')
                   ORDER BY CASE delivery_status WHEN 'pending' THEN 0 ELSE 1 END,
                            updated_at, id
                   LIMIT ?"#,
            )
            .bind(session_id)
            .bind(
                i64::try_from(snapshot_max_items)
                    .map_err(|_| "Delivery Flush snapshot_max_items 超出 SQLite INTEGER 范围")?,
            )
            .fetch_all(&mut *tx)
            .await?;
            let completed_thread_ids = delivery_rows
                .iter()
                .map(|row| row.get::<String, _>("id"))
                .collect::<Vec<_>>();
            let result_event_ids = delivery_rows
                .iter()
                .filter_map(|row| row.get::<Option<String>, _>("result_event_id"))
                .collect::<Vec<_>>();

            let current_generation =
                sqlx::query_scalar::<_, i64>("SELECT generation FROM runtime_timers WHERE id = ?")
                    .bind(timer_id)
                    .fetch_optional(&mut *tx)
                    .await?
                    .unwrap_or(0);
            let generation = current_generation
                .checked_add(1)
                .ok_or("Delivery Flush generation 溢出")?;
            let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            let due_at_text = due_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            let payload = serde_json::to_string(&serde_json::json!({
                "session_id": session_id,
                "first_pending_at": first_pending_at,
                "latest_pending_at": latest_pending_at,
                "merge_window_secs": merge_window_secs,
                "max_wait_secs": max_wait_secs,
                "completed_thread_ids": completed_thread_ids,
                "result_event_ids": result_event_ids,
            }))?;
            sqlx::query(
                r#"INSERT INTO runtime_timers
                   (id, generation, kind, owner_id, due_at, status, payload_json,
                    created_at, updated_at)
                   VALUES (?, ?, 'delivery_flush', ?, ?, 'pending', ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     generation = excluded.generation,
                     kind = 'delivery_flush',
                     owner_id = excluded.owner_id,
                     due_at = excluded.due_at,
                     status = 'pending',
                     payload_json = excluded.payload_json,
                     claimed_by = NULL,
                     claim_expires_at = NULL,
                     last_error = NULL,
                     updated_at = excluded.updated_at,
                     fired_at = NULL"#,
            )
            .bind(timer_id)
            .bind(generation)
            .bind(session_id)
            .bind(due_at_text)
            .bind(payload)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            let row = sqlx::query("SELECT * FROM runtime_timers WHERE id = ?")
                .bind(timer_id)
                .fetch_one(&mut *tx)
                .await?;
            Ok(Some(runtime_timer_from_row(&row)?))
        }
        .await;
        match operation {
            Ok(timer) => {
                tx.commit().await?;
                Ok(timer)
            }
            Err(error) => {
                let _ = tx.rollback().await;
                Err(error)
            }
        }
    }

    async fn commit_delivery_flush(
        &self,
        timer_id: &str,
        generation: u64,
        event: &Event,
        thread: &NewThread,
    ) -> Result<DeliveryFlushCommit, Box<dyn std::error::Error + Send + Sync>> {
        if event.topic != "chat/thread_completion_ready" {
            return Err("Delivery Flush 只能提交 chat/thread_completion_ready Event".into());
        }
        let session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Delivery Flush Event 缺少 session_id")?;
        let generation = i64::try_from(generation)
            .map_err(|_| "Delivery Flush generation 超出 SQLite INTEGER 范围")?;
        let mut tx = self.pool.begin().await?;
        let timer = sqlx::query(
            "SELECT generation, kind, owner_id, status FROM runtime_timers WHERE id = ?",
        )
        .bind(timer_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(timer) = timer else {
            tx.commit().await?;
            return Ok(DeliveryFlushCommit::Stale);
        };
        if timer.get::<i64, _>("generation") != generation
            || timer.get::<String, _>("kind") != "delivery_flush"
            || timer.get::<String, _>("owner_id") != session_id
            || timer.get::<String, _>("status") != "claimed"
        {
            tx.commit().await?;
            return Ok(DeliveryFlushCommit::Stale);
        }
        let has_pending = sqlx::query_scalar::<_, i64>(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE session_id = ? AND delivery_status = 'pending')",
        )
        .bind(session_id)
        .fetch_one(&mut *tx)
        .await?
            != 0;
        if !has_pending {
            tx.commit().await?;
            return Ok(DeliveryFlushCommit::Empty);
        }

        let thread = ensure_thread_in_transaction(&mut tx, thread).await?;
        let inserted = append_event_idempotent_in_transaction(&mut tx, event).await?;
        append_direct_thread_signal_in_transaction(&mut tx, event, &thread.id).await?;
        tx.commit().await?;
        Ok(if inserted {
            DeliveryFlushCommit::Committed
        } else {
            DeliveryFlushCommit::Existing {
                event_id: event.id.clone(),
            }
        })
    }

    async fn commit_delivery_flush_reply(
        &self,
        timer_id: &str,
        generation: u64,
        event: &Event,
    ) -> Result<DeliveryFlushCommit, Box<dyn std::error::Error + Send + Sync>> {
        if event.topic != "chat/reply" {
            return Err("Delivery Fast Path 只能提交 chat/reply Event".into());
        }
        let session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Delivery Fast Path Event 缺少 session_id")?;
        let covers = event
            .payload
            .get("covers")
            .and_then(JsonValue::as_array)
            .ok_or("Delivery Fast Path Event 缺少 covers")?
            .iter()
            .filter_map(JsonValue::as_str)
            .collect::<Vec<_>>();
        if covers.is_empty() {
            return Err("Delivery Fast Path 至少覆盖一个 Thread".into());
        }
        let generation = i64::try_from(generation)
            .map_err(|_| "Delivery Fast Path generation 超出 SQLite INTEGER 范围")?;
        let mut tx = self.pool.begin().await?;
        let timer = sqlx::query(
            "SELECT generation, kind, owner_id, status FROM runtime_timers WHERE id = ?",
        )
        .bind(timer_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(timer) = timer else {
            tx.commit().await?;
            return Ok(DeliveryFlushCommit::Stale);
        };
        if timer.get::<i64, _>("generation") != generation
            || timer.get::<String, _>("kind") != "delivery_flush"
            || timer.get::<String, _>("owner_id") != session_id
            || timer.get::<String, _>("status") != "claimed"
        {
            tx.commit().await?;
            return Ok(DeliveryFlushCommit::Stale);
        }
        if sqlx::query_scalar::<_, i64>("SELECT EXISTS(SELECT 1 FROM events WHERE id = ?)")
            .bind(&event.id)
            .fetch_one(&mut *tx)
            .await?
            != 0
        {
            tx.commit().await?;
            return Ok(DeliveryFlushCommit::Existing {
                event_id: event.id.clone(),
            });
        }

        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        for thread_id in covers {
            let updated = sqlx::query(
                "UPDATE threads SET revision = revision + 1, delivery_status = 'delivered', delivery_event_id = ?, updated_at = ? WHERE id = ? AND session_id = ? AND delivery_status IN ('pending', 'deferred')",
            )
            .bind(&event.id)
            .bind(&now)
            .bind(thread_id)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
            if updated.rows_affected() != 1 {
                tx.rollback().await?;
                return Ok(DeliveryFlushCommit::Stale);
            }
        }
        append_event_in_transaction(&mut tx, event).await?;
        let activity_at = event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
            .bind(&activity_at)
            .bind(&activity_at)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(DeliveryFlushCommit::Committed)
    }

    async fn update_thread(
        &self,
        id: &str,
        expected_revision: u64,
        kind: Option<ThreadKind>,
        lifecycle: Option<ThreadLifecycle>,
        result_text: Option<&str>,
        result_event_id: Option<&str>,
        delivery_status: Option<DeliveryStatus>,
        delivery_event_id: Option<&str>,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(expected_revision)
            .map_err(|_| "Thread revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE threads
               SET revision = revision + 1,
                   kind = COALESCE(?, kind),
                   status = COALESCE(?, status),
                   result_text = COALESCE(?, result_text),
                   result_event_id = COALESCE(?, result_event_id),
                   delivery_status = COALESCE(?, delivery_status),
                   delivery_event_id = COALESCE(?, delivery_event_id),
                   updated_at = ?
               WHERE id = ? AND revision = ?"#,
        )
        .bind(kind.map(ThreadKind::as_str))
        .bind(lifecycle.map(ThreadLifecycle::as_str))
        .bind(result_text)
        .bind(result_event_id)
        .bind(delivery_status.map(DeliveryStatus::as_str))
        .bind(delivery_event_id)
        .bind(now)
        .bind(id)
        .bind(expected_revision)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ThreadMutation::Updated(
                self.get_thread(id).await?.ok_or("Thread 更新后无法读取")?,
            ));
        }
        Ok(match self.get_thread(id).await? {
            Some(current) => ThreadMutation::Conflict { current },
            None => ThreadMutation::NotFound,
        })
    }

    async fn update_thread_evaluation_policy(
        &self,
        id: &str,
        expected_revision: u64,
        selection: &crate::model_selection::ModelSelection,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mut selection = selection.clone();
        selection.normalize()?;
        let row = sqlx::query(
            r#"UPDATE threads SET revision = revision + 1, evaluation_policy_revision = revision + 1,
               model_alias = ?, reasoning_effort = ?, updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'open' RETURNING *"#,
        )
        .bind(selection.model)
        .bind(selection.reasoning_effort)
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .fetch_optional(&self.pool)
        .await?;
        if let Some(row) = row {
            return Ok(ThreadMutation::Updated(thread_from_row(&row)?));
        }
        Ok(match self.get_thread(id).await? {
            Some(current) => ThreadMutation::Conflict { current },
            None => ThreadMutation::NotFound,
        })
    }

    async fn get_thread_evaluation_policy(
        &self,
        id: &str,
    ) -> Result<
        Option<crate::memory::ThreadEvaluationPolicyState>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        let row = sqlx::query("SELECT * FROM threads WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.map(|row| {
            Ok(crate::memory::ThreadEvaluationPolicyState {
                thread: thread_from_row(&row)?,
                control_revision: row
                    .try_get::<Option<i64>, _>("evaluation_policy_revision")?
                    .map(u64::try_from)
                    .transpose()?,
            })
        })
        .transpose()
    }

    async fn control_thread(
        &self,
        id: &str,
        expected_revision: u64,
        action: ThreadControlAction,
        reason: Option<&str>,
        actor: Option<&str>,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(expected_revision)
            .map_err(|_| "Thread revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        if action == ThreadControlAction::Cancel {
            let mut tx = self.pool.begin().await?;
            // SQLite begins a deferred transaction. If we read the Thread
            // first and a concurrent outcome transaction acquires the writer
            // slot, upgrading this read snapshot later fails immediately with
            // SQLITE_BUSY; busy_timeout cannot serialize that upgrade. Take
            // the writer slot before reading so operator cancellation and a late
            // physical outcome race on revision/generation fences instead of
            // leaking a storage error to the Scheduler Kernel.
            sqlx::query("UPDATE threads SET revision = revision WHERE id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            let row = sqlx::query("SELECT * FROM threads WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
            let Some(row) = row else {
                tx.commit().await?;
                return Ok(ThreadMutation::NotFound);
            };
            let current = thread_from_row(&row)?;
            if i64::try_from(current.revision)? != expected_revision
                || current.lifecycle != ThreadLifecycle::Open
            {
                tx.commit().await?;
                return Ok(ThreadMutation::Conflict { current });
            }

            let reason = reason.unwrap_or("Thread 被操作员取消");
            let actor = actor.unwrap_or("Runtime-Operator");
            let result_event = thread_cancellation_event(&current, reason, actor);
            append_event_in_transaction(&mut tx, &result_event).await?;
            let terminal_event_sequence =
                sqlx::query_scalar::<_, i64>("SELECT rowid FROM events WHERE id = ?")
                    .bind(&result_event.id)
                    .fetch_one(&mut *tx)
                    .await?;
            let outcome_id = format!("outcome_{}_g{}", current.id, current.generation);
            let activation_id =
                format!("activation_control_{}_g{}", current.id, current.generation);
            sqlx::query(
                r#"INSERT INTO thread_activations
                   (id, revision, generation, agent_id, context_id, session_id,
                    initiating_principal_id, trigger_event_id, trigger_sequence, trigger_kind,
                    parent_activation_id, root_turn_id, status, claimed_by,
                    created_at, updated_at)
                   VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'cancelled', NULL, ?, ?)"#,
            )
            .bind(&activation_id)
            .bind(i64::try_from(current.generation)?)
            .bind(&current.agent_id)
            .bind(&current.context_id)
            .bind(&current.session_id)
            .bind(&current.initiating_principal_id)
            .bind(&result_event.id)
            .bind(terminal_event_sequence)
            .bind(&result_event.event_type)
            .bind(&current.root_turn_id)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            // Cancelling a Thread is one terminal state transition, not merely a
            // synthetic cancellation outcome. Fence every physical
            // Activation and pending input from the generation being closed
            // in the same transaction; otherwise restart recovery can revive
            // a running Activation underneath an already-terminal Thread.
            sqlx::query(
                r#"UPDATE thread_activations
                   SET revision = revision + 1, status = 'cancelled',
                       claimed_by = NULL, lease_expires_at = NULL, updated_at = ?
                   WHERE root_turn_id = ? AND generation = ? AND id <> ?
                     AND status IN ('queued', 'running')"#,
            )
            .bind(&now)
            .bind(&current.root_turn_id)
            .bind(i64::try_from(current.generation)?)
            .bind(&activation_id)
            .execute(&mut *tx)
            .await?;
            // Close logical execution owners in the same transaction, before
            // live futures are interrupted. Member results remain historical
            // facts: cancelling a batch does not fabricate successful outputs.
            sqlx::query(
                r#"UPDATE action_groups
                   SET revision = revision + 1, status = 'cancelled', updated_at = ?, settled_at = ?
                   WHERE thread_id = ? AND status = 'running' AND activation_id IN (
                     SELECT id FROM thread_activations WHERE root_turn_id = ? AND generation = ?
                   )"#,
            )
            .bind(&now)
            .bind(&now)
            .bind(&current.id)
            .bind(&current.root_turn_id)
            .bind(i64::try_from(current.generation)?)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                r#"UPDATE plan_executions
                   SET revision = revision + 1, status = 'cancelled', error = ?,
                       pending_kind = NULL, pending_id = NULL, claimed_by = NULL,
                       claim_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
                   WHERE thread_id = ? AND status IN ('queued', 'running', 'waiting')
                     AND activation_id IN (
                       SELECT id FROM thread_activations WHERE root_turn_id = ? AND generation = ?
                     )"#,
            )
            .bind(reason)
            .bind(&now)
            .bind(&now)
            .bind(&current.id)
            .bind(&current.root_turn_id)
            .bind(i64::try_from(current.generation)?)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                r#"UPDATE thread_signals
                   SET status = 'acknowledged', acknowledged_at = ?
                   WHERE thread_id = ? AND thread_generation = ?
                     AND status IN ('pending', 'claimed')"#,
            )
            .bind(&now)
            .bind(&current.id)
            .bind(i64::try_from(current.generation)?)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                r#"UPDATE schedules
                   SET revision = revision + 1, status = 'cancelled', updated_at = ?
                   WHERE thread_id = ? AND status IN ('queued', 'paused')"#,
            )
            .bind(&now)
            .bind(&current.id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                r#"UPDATE scheduler_dependencies
                   SET status = 'cancelled', updated_at = ?
                   WHERE owner_kind = 'thread' AND owner_id = ?
                     AND owner_generation = ? AND status = 'pending'"#,
            )
            .bind(&now)
            .bind(&current.id)
            .bind(i64::try_from(current.generation)?)
            .execute(&mut *tx)
            .await?;
            user_input::cancel_thread_question_barriers(&mut tx, &current, &now).await?;
            let evidence_refs = vec![result_event.id.clone()];
            let unresolved_failures = vec![reason.to_string()];
            let check_results = serde_json::json!({
                "passed": false,
                "cancelled_by": actor,
                "reason": reason,
            });
            let inserted = sqlx::query(
                r#"INSERT INTO thread_outcomes
                   (thread_id, outcome_id, thread_generation, root_turn_id, activation_id,
                    session_id, terminal_kind, disposition, event_id, summary,
                    artifact_refs_json, evidence_refs_json, check_results_json,
                    unresolved_failures_json, terminal_event_sequence, created_at, delivered_at)
                   VALUES (?, ?, ?, ?, ?, ?, 'cancelled', 'no_reply', ?, ?, '[]', ?, ?, ?, ?, ?, NULL)
                   ON CONFLICT(root_turn_id) DO NOTHING"#,
            )
            .bind(&current.id)
            .bind(&outcome_id)
            .bind(i64::try_from(current.generation)?)
            .bind(&current.root_turn_id)
            .bind(&activation_id)
            .bind(&current.session_id)
            .bind(&result_event.id)
            .bind(reason)
            .bind(serde_json::to_string(&evidence_refs)?)
            .bind(serde_json::to_string(&check_results)?)
            .bind(serde_json::to_string(&unresolved_failures)?)
            .bind(terminal_event_sequence)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            if inserted.rows_affected() != 1 {
                tx.rollback().await?;
                let current = self
                    .get_thread(id)
                    .await?
                    .ok_or("Thread 取消冲突后无法读取")?;
                return Ok(ThreadMutation::Conflict { current });
            }
            let updated = sqlx::query(
                r#"UPDATE threads
                   SET revision = revision + 1, generation = generation + 1,
                       control_state = 'active', status = 'cancelled',
                       result_text = ?, result_event_id = ?, updated_at = ?
                   WHERE id = ? AND revision = ? AND status = 'open'"#,
            )
            .bind(reason)
            .bind(&result_event.id)
            .bind(&now)
            .bind(id)
            .bind(expected_revision)
            .execute(&mut *tx)
            .await?;
            if updated.rows_affected() != 1 {
                tx.rollback().await?;
                let current = self
                    .get_thread(id)
                    .await?
                    .ok_or("Thread 取消冲突后无法读取")?;
                return Ok(ThreadMutation::Conflict { current });
            }

            let outcome = ThreadOutcomeRecord {
                id: outcome_id.clone(),
                thread_id: current.id.clone(),
                thread_generation: current.generation,
                root_turn_id: current.root_turn_id.clone(),
                activation_id,
                session_id: current.session_id.clone(),
                terminal_kind: ThreadLifecycle::Cancelled,
                disposition: "no_reply".to_string(),
                summary: Some(reason.to_string()),
                result_event_id: result_event.id.clone(),
                artifact_refs: Vec::new(),
                evidence_refs,
                check_results,
                unresolved_failures,
                terminal_event_sequence: Some(u64::try_from(terminal_event_sequence)?),
                created_at: parse_time(&now),
                delivered_at: None,
            };

            if let Some(group_id) = current.supervision.thread_group_id.as_deref() {
                let member = sqlx::query(
                    r#"UPDATE thread_group_members
                       SET status = 'cancelled', outcome_id = ?, updated_at = ?
                       WHERE group_id = ? AND thread_id = ? AND status = 'pending'"#,
                )
                .bind(&outcome_id)
                .bind(&now)
                .bind(group_id)
                .bind(&current.id)
                .execute(&mut *tx)
                .await?;
                if member.rows_affected() != 1 {
                    return Err(format!(
                        "取消 Thread '{}' 时无法原子收口 Group '{}' 成员",
                        current.id, group_id
                    )
                    .into());
                }
                let group_row = sqlx::query("SELECT * FROM thread_groups WHERE id = ?")
                    .bind(group_id)
                    .fetch_one(&mut *tx)
                    .await?;
                let group = thread_group_from_row(&group_row)?;
                let counts = sqlx::query(
                    r#"SELECT
                         COALESCE(SUM(CASE WHEN required = 1 AND status <> 'pending' THEN 1 ELSE 0 END), 0)
                           AS terminal_count,
                         COALESCE(SUM(CASE WHEN required = 1 AND status = 'completed' THEN 1 ELSE 0 END), 0)
                           AS successful_count
                       FROM thread_group_members WHERE group_id = ?"#,
                )
                .bind(group_id)
                .fetch_one(&mut *tx)
                .await?;
                let terminal_count = u64::try_from(counts.get::<i64, _>("terminal_count"))?;
                let successful_count = u64::try_from(counts.get::<i64, _>("successful_count"))?;
                let evaluation = evaluate_thread_group_contract(
                    group.policy,
                    group.required_count,
                    terminal_count,
                    successful_count,
                    &group.completion_contract,
                );
                let next_status = if group.status.is_terminal() {
                    group.status
                } else {
                    evaluation.status
                };
                let transitioned_to_terminal =
                    group.status == ThreadGroupStatus::Open && next_status.is_terminal();
                let terminal_summary = serde_json::json!({
                    "group_id": group.id,
                    "status": next_status.as_str(),
                    "policy": group.policy.as_str(),
                    "required_count": group.required_count,
                    "terminal_count": terminal_count,
                    "successful_count": successful_count,
                    "completion_contract": group.completion_contract,
                    "contract_results": evaluation.contract_results,
                    "last_outcome_id": outcome_id,
                    "last_thread_id": current.id,
                });
                let barrier_id = format!("thread_group_barrier_{}_g{}", group.id, group.generation);
                let barrier_event_id = if group.status.is_terminal() {
                    group.barrier_event_id.as_deref()
                } else if next_status.is_terminal() {
                    Some(barrier_id.as_str())
                } else {
                    None
                };
                let group_update = sqlx::query(
                    r#"UPDATE thread_groups
                       SET revision = revision + 1, terminal_count = ?,
                           successful_count = ?, status = ?,
                           terminal_summary_json = ?, barrier_event_id = ?,
                           updated_at = ?, satisfied_at = COALESCE(satisfied_at, ?)
                       WHERE id = ?"#,
                )
                .bind(i64::try_from(terminal_count)?)
                .bind(i64::try_from(successful_count)?)
                .bind(next_status.as_str())
                .bind(serde_json::to_string(&terminal_summary)?)
                .bind(barrier_event_id)
                .bind(&now)
                .bind(if next_status.is_terminal() {
                    Some(now.as_str())
                } else {
                    None
                })
                .bind(group_id)
                .execute(&mut *tx)
                .await?;
                if transitioned_to_terminal && group_update.rows_affected() == 1 {
                    let terminal_group_row =
                        sqlx::query("SELECT * FROM thread_groups WHERE id = ?")
                            .bind(group_id)
                            .fetch_one(&mut *tx)
                            .await?;
                    let terminal_group = thread_group_from_row(&terminal_group_row)?;
                    let parent =
                        if let Some(parent_id) = current.supervision.parent_thread_id.as_deref() {
                            sqlx::query("SELECT * FROM threads WHERE id = ?")
                                .bind(parent_id)
                                .fetch_optional(&mut *tx)
                                .await?
                                .as_ref()
                                .map(thread_from_row)
                                .transpose()?
                        } else {
                            None
                        };
                    let barrier = thread_group_barrier_event(&terminal_group, parent.as_ref())?;
                    append_event_in_transaction(&mut tx, &barrier).await?;
                    match terminal_group.supervisor_kind {
                        ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation => {
                            let parent = parent
                                .as_ref()
                                .ok_or("attached Thread Group 取消缺少 parent Thread")?;
                            if parent.lifecycle == ThreadLifecycle::Open {
                                append_direct_thread_signal_in_transaction(
                                    &mut tx, &barrier, &parent.id,
                                )
                                .await?;
                            }
                        }
                        ThreadSupervisorKind::Objective => {
                            sqlx::query(
                                r#"UPDATE scheduler_dependencies
                                   SET status = 'satisfied', satisfied_by_event_id = ?,
                                       satisfied_at = COALESCE(satisfied_at, ?), updated_at = ?
                                   WHERE dependency_kind = 'thread_group'
                                     AND dependency_id = ? AND dependency_generation = ?
                                     AND status = 'pending'"#,
                            )
                            .bind(&barrier.id)
                            .bind(&now)
                            .bind(&now)
                            .bind(&terminal_group.id)
                            .bind(i64::try_from(terminal_group.generation)?)
                            .execute(&mut *tx)
                            .await?;
                            let legacy_wait =
                                serde_json::to_string(&ObjectiveWaitCondition::ThreadGroup {
                                    group_id: terminal_group.id.clone(),
                                })?;
                            sqlx::query(
                                r#"UPDATE objectives
                                   SET wait_condition_json = NULL, status_reason = NULL,
                                       revision = revision + 1, updated_at = ?
                                   WHERE id = ? AND wait_condition_json = ?"#,
                            )
                            .bind(&now)
                            .bind(&terminal_group.supervisor_id)
                            .bind(legacy_wait)
                            .execute(&mut *tx)
                            .await?;
                        }
                        ThreadSupervisorKind::Runtime
                        | ThreadSupervisorKind::None
                        | ThreadSupervisorKind::Legacy => {}
                    }
                }
            } else {
                let parent =
                    if let Some(parent_id) = current.supervision.parent_thread_id.as_deref() {
                        sqlx::query("SELECT * FROM threads WHERE id = ?")
                            .bind(parent_id)
                            .fetch_optional(&mut *tx)
                            .await?
                            .as_ref()
                            .map(thread_from_row)
                            .transpose()?
                    } else {
                        None
                    };
                if let Some(barrier) =
                    thread_terminal_barrier_event(&current, &outcome, parent.as_ref())?
                {
                    append_event_in_transaction(&mut tx, &barrier).await?;
                    if matches!(
                        current.supervision.supervisor_kind,
                        ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation
                    ) {
                        let parent = parent
                            .as_ref()
                            .ok_or("attached Thread 取消缺少 parent Thread")?;
                        if parent.lifecycle == ThreadLifecycle::Open {
                            append_direct_thread_signal_in_transaction(
                                &mut tx, &barrier, &parent.id,
                            )
                            .await?;
                        }
                    }
                }
            }
            tx.commit().await?;
            return Ok(ThreadMutation::Updated(
                self.get_thread(id).await?.ok_or("Thread 取消后无法读取")?,
            ));
        }
        let (control_state, lifecycle, generation_delta, predicate) = match action {
            ThreadControlAction::Pause => ("paused", "open", 0_i64, "control_state = 'active'"),
            ThreadControlAction::Resume => ("active", "open", 0_i64, "control_state = 'paused'"),
            ThreadControlAction::Cancel => unreachable!("Cancel 已由终态事务处理"),
        };
        let result = sqlx::query(&format!(
            "UPDATE threads SET revision = revision + 1, generation = generation + ?, control_state = ?, status = ?, updated_at = ? WHERE id = ? AND revision = ? AND status = 'open' AND {predicate}"
        ))
        .bind(generation_delta)
        .bind(control_state)
        .bind(lifecycle)
        .bind(now)
        .bind(id)
        .bind(expected_revision)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ThreadMutation::Updated(
                self.get_thread(id).await?.ok_or("Thread 控制后无法读取")?,
            ));
        }
        Ok(match self.get_thread(id).await? {
            Some(current) => ThreadMutation::Conflict { current },
            None => ThreadMutation::NotFound,
        })
    }

    async fn supersede_thread(
        &self,
        id: &str,
        expected_revision: u64,
        event: &Event,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(expected_revision)
            .map_err(|_| "Thread revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        // Acquire SQLite's single writer slot before reading the revision we
        // are about to fence. This avoids a deferred read-to-write upgrade
        // racing a physical Activation outcome.
        sqlx::query("UPDATE threads SET revision = revision WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        let row = sqlx::query("SELECT * FROM threads WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            tx.commit().await?;
            return Ok(ThreadMutation::NotFound);
        };
        let current = thread_from_row(&row)?;
        if i64::try_from(current.revision)? != expected_revision
            || current.lifecycle != ThreadLifecycle::Open
        {
            tx.commit().await?;
            return Ok(ThreadMutation::Conflict { current });
        }
        validate_thread_supersede_event(&current, event)?;

        // Fence every old-generation input and physical Activation in the
        // same transaction as publishing the corrected intent. A restarted
        // Runtime can therefore observe either the old generation or the new
        // generation, never an unfenced mixture of both.
        sqlx::query(
            r#"UPDATE thread_activations
               SET revision = revision + 1, status = 'cancelled',
                   claimed_by = NULL, lease_expires_at = NULL, updated_at = ?
               WHERE root_turn_id = ? AND generation = ?
                 AND status IN ('queued', 'running')"#,
        )
        .bind(&now)
        .bind(&current.root_turn_id)
        .bind(i64::try_from(current.generation)?)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"UPDATE thread_signals
               SET status = 'acknowledged', acknowledged_at = ?
               WHERE thread_id = ? AND thread_generation = ?
                 AND status IN ('pending', 'claimed')"#,
        )
        .bind(&now)
        .bind(&current.id)
        .bind(i64::try_from(current.generation)?)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"UPDATE schedules
               SET revision = revision + 1, status = 'cancelled', updated_at = ?
               WHERE thread_id = ? AND status IN ('queued', 'paused')"#,
        )
        .bind(&now)
        .bind(&current.id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"UPDATE scheduler_dependencies
               SET status = 'cancelled', updated_at = ?
               WHERE owner_kind = 'thread' AND owner_id = ?
                 AND owner_generation = ? AND status = 'pending'"#,
        )
        .bind(&now)
        .bind(&current.id)
        .bind(i64::try_from(current.generation)?)
        .execute(&mut *tx)
        .await?;
        let updated = sqlx::query(
            r#"UPDATE threads
               SET revision = revision + 1, generation = generation + 1,
                   control_state = 'active', result_text = NULL,
                   result_event_id = NULL, delivery_status = 'none',
                   delivery_event_id = NULL, updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'open'"#,
        )
        .bind(&now)
        .bind(id)
        .bind(expected_revision)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            tx.rollback().await?;
            let current = self
                .get_thread(id)
                .await?
                .ok_or("Thread supersede 冲突后无法读取")?;
            return Ok(ThreadMutation::Conflict { current });
        }
        append_event_in_transaction(&mut tx, event).await?;
        append_direct_thread_signal_in_transaction(&mut tx, event, id).await?;
        tx.commit().await?;
        Ok(ThreadMutation::Updated(
            self.get_thread(id)
                .await?
                .ok_or("Thread supersede 后无法读取")?,
        ))
    }

    async fn bind_thread_target(
        &self,
        id: &str,
        expected_revision: u64,
        target_id: &str,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(expected_revision)
            .map_err(|_| "Thread revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE threads
               SET revision = revision + 1, target_id = ?, updated_at = ?
               WHERE id = ? AND revision = ? AND (target_id IS NULL OR target_id = ?)"#,
        )
        .bind(target_id)
        .bind(now)
        .bind(id)
        .bind(expected_revision)
        .bind(target_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ThreadMutation::Updated(
                self.get_thread(id)
                    .await?
                    .ok_or("Thread Target 绑定后无法读取")?,
            ));
        }
        Ok(match self.get_thread(id).await? {
            Some(current) => ThreadMutation::Conflict { current },
            None => ThreadMutation::NotFound,
        })
    }
}
