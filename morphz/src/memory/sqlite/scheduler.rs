use super::*;

#[async_trait::async_trait]
impl SchedulerDependencyStore for SqliteStore {
    async fn register_scheduler_dependency(
        &self,
        dependency: NewSchedulerDependency,
    ) -> Result<SchedulerDependencyMutation, Box<dyn std::error::Error + Send + Sync>> {
        if dependency.owner_generation == 0 || dependency.dependency_generation == 0 {
            return Err("Scheduler dependency generation 必须大于 0".into());
        }
        if dependency.id.trim().is_empty()
            || dependency.owner_id.trim().is_empty()
            || dependency.dependency_id.trim().is_empty()
        {
            return Err("Scheduler dependency identity 不能为空".into());
        }
        let owner_generation = i64::try_from(dependency.owner_generation)
            .map_err(|_| "Scheduler dependency owner generation 超出 SQLite INTEGER 范围")?;
        let dependency_generation = i64::try_from(dependency.dependency_generation)
            .map_err(|_| "Scheduler dependency generation 超出 SQLite INTEGER 范围")?;
        let metadata_json = serde_json::to_string(&dependency.metadata)?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        let inserted = sqlx::query(
            r#"INSERT OR IGNORE INTO scheduler_dependencies
               (id, owner_kind, owner_id, owner_generation,
                dependency_kind, dependency_id, dependency_generation,
                required, status, metadata_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)"#,
        )
        .bind(&dependency.id)
        .bind(dependency.owner_kind.as_str())
        .bind(&dependency.owner_id)
        .bind(owner_generation)
        .bind(dependency.dependency_kind.as_str())
        .bind(&dependency.dependency_id)
        .bind(dependency_generation)
        .bind(i64::from(dependency.required))
        .bind(metadata_json)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        let row = sqlx::query("SELECT * FROM scheduler_dependencies WHERE id = ?")
            .bind(&dependency.id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.commit().await?;
        let Some(row) = row else {
            return Err("Scheduler dependency 写入后无法读取".into());
        };
        let current = scheduler_dependency_from_row(&row)?;
        if inserted {
            return Ok(SchedulerDependencyMutation::Updated(current));
        }
        let exact = current.owner_kind == dependency.owner_kind
            && current.owner_id == dependency.owner_id
            && current.owner_generation == dependency.owner_generation
            && current.dependency_kind == dependency.dependency_kind
            && current.dependency_id == dependency.dependency_id
            && current.dependency_generation == dependency.dependency_generation
            && current.required == dependency.required
            && current.metadata == dependency.metadata;
        if exact {
            Ok(SchedulerDependencyMutation::Existing(current))
        } else {
            Ok(SchedulerDependencyMutation::Conflict {
                current,
                reason: "同一 Scheduler dependency ID 已被不同内容占用".to_string(),
            })
        }
    }

    async fn get_scheduler_dependency(
        &self,
        id: &str,
    ) -> Result<Option<SchedulerDependencyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query("SELECT * FROM scheduler_dependencies WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(scheduler_dependency_from_row).transpose()
    }

    async fn list_scheduler_dependencies(
        &self,
        filter: SchedulerDependencyFilter,
    ) -> Result<Vec<SchedulerDependencyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut builder =
            QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM scheduler_dependencies WHERE 1=1");
        if let Some(owner_kind) = filter.owner_kind {
            builder
                .push(" AND owner_kind = ")
                .push_bind(owner_kind.as_str());
        }
        if let Some(owner_id) = filter.owner_id {
            builder.push(" AND owner_id = ").push_bind(owner_id);
        }
        if let Some(dependency_kind) = filter.dependency_kind {
            builder
                .push(" AND dependency_kind = ")
                .push_bind(dependency_kind.as_str());
        }
        if let Some(dependency_id) = filter.dependency_id {
            builder
                .push(" AND dependency_id = ")
                .push_bind(dependency_id);
        }
        if let Some(status) = filter.status {
            builder.push(" AND status = ").push_bind(status.as_str());
        }
        if filter.required_only {
            builder.push(" AND required = 1");
        }
        builder.push(" ORDER BY created_at, id");
        builder
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(scheduler_dependency_from_row)
            .collect()
    }

    async fn list_scheduler_dependencies_for_owners(
        &self,
        owner_kind: SchedulerDependencyOwnerKind,
        owner_ids: &[String],
    ) -> Result<Vec<SchedulerDependencyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if owner_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT * FROM scheduler_dependencies WHERE owner_kind = ",
        );
        query
            .push_bind(owner_kind.as_str())
            .push(" AND owner_id IN (");
        {
            let mut values = query.separated(", ");
            for owner_id in owner_ids {
                values.push_bind(owner_id);
            }
        }
        query.push(") ORDER BY created_at, id");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(scheduler_dependency_from_row).collect()
    }

    async fn list_objective_projection_dependencies(
        &self,
        owners: &[(String, u64)],
    ) -> Result<Vec<SchedulerDependencyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for chunk in owners.chunks(128) {
            if chunk.is_empty() {
                continue;
            }
            let mut query =
                sqlx::QueryBuilder::<sqlx::Sqlite>::new("WITH owners(id,generation) AS (VALUES ");
            {
                let mut values = query.separated(",");
                for (id, generation) in chunk {
                    values
                        .push("(")
                        .push_bind_unseparated(id)
                        .push_unseparated(",")
                        .push_bind_unseparated(i64::try_from(*generation)?)
                        .push_unseparated(")");
                }
            }
            query.push(") SELECT d.* FROM owners o JOIN scheduler_dependencies d ON d.owner_id=o.id AND d.owner_generation=o.generation WHERE d.owner_kind='objective' AND d.status='pending' AND d.required=TRUE ORDER BY d.owner_id,d.id");
            let rows = query.build().fetch_all(&self.pool).await?;
            for row in &rows {
                records.push(scheduler_dependency_from_row(row)?);
            }
        }
        Ok(records)
    }

    async fn list_thread_projection_dependencies(
        &self,
        owners: &[(String, u64)],
    ) -> Result<Vec<SchedulerDependencyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let owners = owners
            .iter()
            .map(|(id, generation)| {
                i64::try_from(*generation).map(|generation| (id.clone(), generation))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut records = std::collections::BTreeMap::new();
        for chunk in owners.chunks(128) {
            let mut query = sqlite_thread_projection_dependencies_query(chunk);
            for row in query.build().fetch_all(&self.pool).await? {
                let edge = scheduler_dependency_from_row(&row)?;
                records.insert(edge.id.clone(), edge);
            }
        }
        let mut records = records.into_values().collect::<Vec<_>>();
        records.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(records)
    }

    async fn list_pending_user_input_dependencies(
        &self,
        ids: &[String],
    ) -> Result<Vec<SchedulerDependencyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if ids.len() > 1000 {
            return Err("question owner scope exceeds 1000".into());
        }
        let mut result = Vec::new();
        for chunk in ids.chunks(50) {
            let mut q = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
            for (i, id) in chunk.iter().enumerate() {
                if i > 0 {
                    q.push(" UNION ALL ");
                }
                q.push("SELECT * FROM (SELECT d.* FROM scheduler_dependencies d WHERE d.owner_kind='thread' AND d.owner_id=").push_bind(id.clone()).push(" AND d.dependency_kind='user_input' AND d.status='pending' AND d.required=TRUE AND EXISTS(SELECT 1 FROM threads p WHERE p.id=d.owner_id AND p.generation=d.owner_generation AND p.status='open') ORDER BY d.id LIMIT 2) question_owner");
            }
            let records = q
                .build()
                .fetch_all(&self.pool)
                .await?
                .iter()
                .map(scheduler_dependency_from_row)
                .collect::<Result<Vec<_>, _>>()?;
            let mut owners = std::collections::HashSet::new();
            for record in records {
                if !owners.insert(record.owner_id.clone()) {
                    return Err("More than one pending question exists for an owner".into());
                }
                result.push(record);
            }
        }
        Ok(result)
    }

    async fn list_active_objective_user_input_dependencies(
        &self,
        ids: &[String],
    ) -> Result<Vec<SchedulerDependencyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if ids.len() > 1000 {
            return Err("question owner scope exceeds 1000".into());
        }
        let mut result = Vec::new();
        for chunk in ids.chunks(50) {
            let mut q = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
            for (i, id) in chunk.iter().enumerate() {
                if i > 0 {
                    q.push(" UNION ALL ");
                }
                q.push("SELECT * FROM (SELECT d.* FROM scheduler_dependencies d WHERE d.owner_kind='objective' AND d.owner_id=").push_bind(id.clone()).push(" AND d.dependency_kind='user_input' AND d.status='pending' AND d.required=TRUE AND EXISTS(SELECT 1 FROM objectives p WHERE p.id=d.owner_id AND p.generation=d.owner_generation AND p.status='active') ORDER BY d.id LIMIT 2) question_owner");
            }
            let records = q
                .build()
                .fetch_all(&self.pool)
                .await?
                .iter()
                .map(scheduler_dependency_from_row)
                .collect::<Result<Vec<_>, _>>()?;
            let mut owners = std::collections::HashSet::new();
            for record in records {
                if !owners.insert(record.owner_id.clone()) {
                    return Err("More than one pending question exists for an owner".into());
                }
                result.push(record);
            }
        }
        Ok(result)
    }

    async fn satisfy_scheduler_dependency(
        &self,
        id: &str,
        owner_generation: u64,
        dependency_generation: u64,
        satisfied_by_event_id: &str,
    ) -> Result<SchedulerDependencyMutation, Box<dyn std::error::Error + Send + Sync>> {
        if satisfied_by_event_id.trim().is_empty() {
            return Err("Scheduler dependency satisfaction Event ID 不能为空".into());
        }
        let owner_generation = i64::try_from(owner_generation)
            .map_err(|_| "Scheduler dependency owner generation 超出 SQLite INTEGER 范围")?;
        let dependency_generation = i64::try_from(dependency_generation)
            .map_err(|_| "Scheduler dependency generation 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE scheduler_dependencies
               SET status = 'satisfied', satisfied_by_event_id = ?,
                   satisfied_at = ?, updated_at = ?
               WHERE id = ? AND owner_generation = ? AND dependency_generation = ?
                 AND status = 'pending'"#,
        )
        .bind(satisfied_by_event_id)
        .bind(&now)
        .bind(&now)
        .bind(id)
        .bind(owner_generation)
        .bind(dependency_generation)
        .execute(&self.pool)
        .await?;
        let Some(current) = self.get_scheduler_dependency(id).await? else {
            return Ok(SchedulerDependencyMutation::NotFound);
        };
        if result.rows_affected() == 1 {
            return Ok(SchedulerDependencyMutation::Updated(current));
        }
        if current.owner_generation == u64::try_from(owner_generation).unwrap_or_default()
            && current.dependency_generation
                == u64::try_from(dependency_generation).unwrap_or_default()
            && current.status == SchedulerDependencyStatus::Satisfied
            && current.satisfied_by_event_id.as_deref() == Some(satisfied_by_event_id)
        {
            return Ok(SchedulerDependencyMutation::Existing(current));
        }
        Ok(SchedulerDependencyMutation::Conflict {
            current,
            reason: "Scheduler dependency fence、状态或 satisfaction Event 不匹配".to_string(),
        })
    }

    async fn satisfy_thread_resource_dependency(
        &self,
        id: &str,
        owner_generation: u64,
        dependency_generation: u64,
        satisfied_by_event_id: &str,
        wake_event: &Event,
    ) -> Result<ThreadResourceWakeCommit, Box<dyn std::error::Error + Send + Sync>> {
        if satisfied_by_event_id.trim().is_empty() {
            return Err("Thread Resource dependency satisfaction Event ID 不能为空".into());
        }
        let owner_generation_i64 = i64::try_from(owner_generation)
            .map_err(|_| "Scheduler dependency owner generation 超出 SQLite INTEGER 范围")?;
        let dependency_generation_i64 = i64::try_from(dependency_generation)
            .map_err(|_| "Scheduler dependency generation 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        // SQLite serializes writers. This harmless write acquires the write
        // lock before the dependency is inspected, so satisfaction and the
        // direct Thread Signal form one fenced transition.
        sqlx::query("UPDATE scheduler_dependencies SET updated_at = updated_at WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        let row = sqlx::query("SELECT * FROM scheduler_dependencies WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| format!("Thread Resource dependency '{id}' 不存在"))?;
        let current = scheduler_dependency_from_row(&row)?;
        if current.owner_kind != SchedulerDependencyOwnerKind::Thread
            || current.dependency_kind != SchedulerDependencyKind::Resource
        {
            return Err(
                format!("Scheduler dependency '{id}' 不是 Thread Resource dependency").into(),
            );
        }
        if current.owner_generation != owner_generation
            || current.dependency_generation != dependency_generation
        {
            return Err(
                format!("Thread Resource dependency '{id}' generation fence 不匹配").into(),
            );
        }
        if current.status == SchedulerDependencyStatus::Satisfied
            && current.satisfied_by_event_id.as_deref() == Some(satisfied_by_event_id)
        {
            let stored = stored_event_in_transaction(
                &mut tx,
                &wake_event.id,
                wake_event
                    .payload
                    .get("context_id")
                    .and_then(JsonValue::as_str)
                    .ok_or("Thread Resource wake Event 缺少 context_id")?,
            )
            .await?
            .ok_or_else(|| {
                format!(
                    "Thread Resource dependency '{}' 已满足，但 wake Event '{}' 不存在",
                    id, wake_event.id
                )
            })?;
            tx.commit().await?;
            return Ok(ThreadResourceWakeCommit {
                dependency: current,
                wake_event: stored,
                existing: true,
            });
        }
        if current.status != SchedulerDependencyStatus::Pending {
            return Err(format!(
                "Thread Resource dependency '{}' 当前状态为 '{}'，不能满足",
                id,
                current.status.as_str()
            )
            .into());
        }
        let thread = sqlx::query("SELECT generation, status FROM threads WHERE id = ?")
            .bind(&current.owner_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| format!("Thread '{}' 不存在", current.owner_id))?;
        if thread.get::<i64, _>("generation") != owner_generation_i64
            || thread.get::<String, _>("status") != "open"
        {
            return Err(format!(
                "Thread Resource dependency '{}' 的 owner Thread 已终结或 generation 已变化",
                id
            )
            .into());
        }
        append_event_in_transaction(&mut tx, wake_event).await?;
        append_direct_thread_signal_in_transaction(&mut tx, wake_event, &current.owner_id).await?;
        let updated = sqlx::query(
            r#"UPDATE scheduler_dependencies
               SET status = 'satisfied', satisfied_by_event_id = ?,
                   satisfied_at = ?, updated_at = ?
               WHERE id = ? AND owner_generation = ? AND dependency_generation = ?
                 AND status = 'pending'"#,
        )
        .bind(satisfied_by_event_id)
        .bind(&now)
        .bind(&now)
        .bind(id)
        .bind(owner_generation_i64)
        .bind(dependency_generation_i64)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(format!("Thread Resource dependency '{id}' 无法原子满足").into());
        }
        let row = sqlx::query("SELECT * FROM scheduler_dependencies WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        let dependency = scheduler_dependency_from_row(&row)?;
        tx.commit().await?;
        Ok(ThreadResourceWakeCommit {
            dependency,
            wake_event: wake_event.clone(),
            existing: false,
        })
    }

    async fn cancel_scheduler_dependencies(
        &self,
        owner_kind: SchedulerDependencyOwnerKind,
        owner_id: &str,
        owner_generation: u64,
    ) -> Result<u64, Box<dyn std::error::Error + Send + Sync>> {
        let owner_generation = i64::try_from(owner_generation)
            .map_err(|_| "Scheduler dependency owner generation 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        Ok(sqlx::query(
            r#"UPDATE scheduler_dependencies
               SET status = 'cancelled', updated_at = ?
               WHERE owner_kind = ? AND owner_id = ? AND owner_generation = ?
                 AND status = 'pending'"#,
        )
        .bind(now)
        .bind(owner_kind.as_str())
        .bind(owner_id)
        .bind(owner_generation)
        .execute(&self.pool)
        .await?
        .rows_affected())
    }
}
