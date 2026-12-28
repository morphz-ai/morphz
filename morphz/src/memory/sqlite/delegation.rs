use super::*;

#[async_trait::async_trait]
impl DelegationStore for SqliteStore {
    async fn has_pending_attached_delegation(
        &self,
        activation: &crate::memory::ThreadActivationRecord,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        Ok(
            sqlx::query_scalar(crate::memory::delegation_page::PENDING_ATTACHED)
                .bind(&activation.session_id)
                .bind(&activation.context_id)
                .bind(&activation.agent_id)
                .bind(activation.initiating_principal_id.as_deref())
                .bind(&activation.root_turn_id)
                .bind(i64::try_from(activation.generation)?)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    async fn read_delegation_page(
        &self,
        request: &crate::memory::delegation_page::DelegationPageQuery,
    ) -> Result<
        crate::memory::delegation_page::DelegationPage,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        let rows = crate::memory::delegation_page::page_query!(sqlx::Sqlite, request)?
            .build()
            .fetch_all(&self.pool)
            .await?;
        crate::memory::delegation_page::finish_page!(rows, request, |row| Ok(delegation_from_row(
            row
        )))
    }

    async fn create_delegation_scaffold(
        &self,
        context: NewCognitiveContext,
        session: NewSession,
        delegation: NewDelegation,
    ) -> Result<DelegationRecord, Box<dyn std::error::Error + Send + Sync>> {
        if context.id != session.context_id
            || context.id != delegation.child_context_id
            || session.id != delegation.child_session_id
            || context.agent_id != session.agent_id
            || context.agent_id != delegation.agent_id
            || session.parent_session_id.is_some()
        {
            return Err("Delegation scaffold 的 Context/Session/Agent 路由不一致".into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        // Delegate requests are emitted while the parent Action Group is still
        // committing its durable member results. SQLite begins transactions in
        // deferred mode, so reading the parent first and writing the child
        // scaffold later can fail with SQLITE_BUSY_SNAPSHOT when those commits
        // overlap. Acquire the single-writer slot before the validation read;
        // the parent Session is the stable causal row and the no-op update does
        // not change its logical revision or timestamps.
        let fenced = sqlx::query("UPDATE sessions SET updated_at = updated_at WHERE id = ?")
            .bind(&delegation.parent_session_id)
            .execute(&mut *tx)
            .await?;
        if fenced.rows_affected() != 1 {
            return Err(format!("父 Session '{}' 不存在", delegation.parent_session_id).into());
        }
        let parent = sqlx::query("SELECT agent_id, context_id FROM sessions WHERE id = ?")
            .bind(&delegation.parent_session_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| format!("父 Session '{}' 不存在", delegation.parent_session_id))?;
        if parent.get::<String, _>("context_id") != delegation.parent_context_id
            || parent.get::<String, _>("agent_id") != delegation.agent_id
        {
            return Err("Delegation scaffold 的父 Session 路由不一致".into());
        }
        sqlx::query(
            "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
        )
        .bind(&context.id)
        .bind(&context.agent_id)
        .bind(&context.title)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO sessions
               (id, agent_id, context_id, parent_session_id, title, status, created_at, updated_at, last_activity_at)
               VALUES (?, ?, ?, NULL, ?, 'active', ?, ?, ?)"#,
        )
        .bind(&session.id)
        .bind(&session.agent_id)
        .bind(&session.context_id)
        .bind(&session.title)
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO session_mounts (session_id, generation, context_id, mount_kind, mounted_at, unmounted_at) VALUES (?, 1, ?, ?, ?, NULL)",
        )
        .bind(&session.id)
        .bind(&session.context_id)
        .bind(session.mount_kind.as_str())
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query(
            r#"INSERT INTO delegations
               (id, agent_id, parent_context_id, parent_session_id, child_context_id, child_session_id,
                initiating_principal_id, task, success_when, context_scope, status, result_event_id,
                created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?) RETURNING *"#,
        )
        .bind(&delegation.id)
        .bind(&delegation.agent_id)
        .bind(&delegation.parent_context_id)
        .bind(&delegation.parent_session_id)
        .bind(&delegation.child_context_id)
        .bind(&delegation.child_session_id)
        .bind(&delegation.initiating_principal_id)
        .bind(&delegation.task)
        .bind(&delegation.success_when)
        .bind(&delegation.context_scope)
        .bind(&now)
        .bind(&now)
        .fetch_one(&mut *tx)
        .await?;
        let created = delegation_from_row(&row);
        tx.commit().await?;
        Ok(created)
    }

    async fn create_delegation(
        &self,
        delegation: NewDelegation,
    ) -> Result<DelegationRecord, Box<dyn std::error::Error + Send + Sync>> {
        let parent = self
            .get_session(&delegation.parent_session_id)
            .await?
            .ok_or_else(|| format!("父 Session '{}' 不存在", delegation.parent_session_id))?;
        let child = self
            .get_session(&delegation.child_session_id)
            .await?
            .ok_or_else(|| format!("子 Session '{}' 不存在", delegation.child_session_id))?;
        if parent.context_id != delegation.parent_context_id
            || child.context_id != delegation.child_context_id
            || parent.agent_id != delegation.agent_id
            || child.agent_id != delegation.agent_id
        {
            return Err("Delegation 的 Agent/Context/Session 路由不一致".into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO delegations
               (id, agent_id, parent_context_id, parent_session_id, child_context_id, child_session_id,
                initiating_principal_id, task, success_when, context_scope, status, result_event_id,
                created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?)"#,
        )
        .bind(&delegation.id)
        .bind(&delegation.agent_id)
        .bind(&delegation.parent_context_id)
        .bind(&delegation.parent_session_id)
        .bind(&delegation.child_context_id)
        .bind(&delegation.child_session_id)
        .bind(&delegation.initiating_principal_id)
        .bind(&delegation.task)
        .bind(&delegation.success_when)
        .bind(&delegation.context_scope)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        self.get_delegation(&delegation.id)
            .await?
            .ok_or_else(|| "Delegation 创建后无法读取".into())
    }

    async fn get_delegation(
        &self,
        id: &str,
    ) -> Result<Option<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            "SELECT id, agent_id, parent_context_id, parent_session_id, child_context_id, child_session_id, initiating_principal_id, task, success_when, context_scope, status, result_event_id, created_at, updated_at FROM delegations WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(delegation_from_row))
    }

    async fn get_delegation_by_child_session(
        &self,
        child_session_id: &str,
    ) -> Result<Option<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            "SELECT id, agent_id, parent_context_id, parent_session_id, child_context_id, child_session_id, initiating_principal_id, task, success_when, context_scope, status, result_event_id, created_at, updated_at FROM delegations WHERE child_session_id = ?",
        )
        .bind(child_session_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(delegation_from_row))
    }

    async fn list_delegations(
        &self,
        filter: DelegationFilter,
    ) -> Result<Vec<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        // SQLite otherwise prefers the older status-leading index for the unscoped
        // startup recovery query and sorts both active status ranges in a temporary
        // B-tree. This exact query is the only caller that intentionally walks the
        // complete active lifecycle in ascending keyset order, so select its partial
        // ordered index explicitly. Scoped product queries remain free to choose the
        // parent/child/status indexes.
        let use_active_recovery_index = filter.agent_id.is_none()
            && filter.parent_context_id.is_none()
            && filter.parent_session_id.is_none()
            && filter.child_context_id.is_none()
            && filter.child_session_id.is_none()
            && filter.related_context_id.is_none()
            && filter.related_session_id.is_none()
            && filter.related_context_ids.is_empty()
            && filter.statuses.is_empty()
            && !filter.include_terminal
            && !filter.newest_first;
        let from = if use_active_recovery_index {
            " FROM delegations INDEXED BY idx_delegations_active_updated WHERE 1=1"
        } else {
            " FROM delegations WHERE 1=1"
        };
        let mut query = QueryBuilder::new(format!(
            "SELECT id, agent_id, parent_context_id, parent_session_id, child_context_id, child_session_id, initiating_principal_id, task, success_when, context_scope, status, result_event_id, created_at, updated_at{from}"
        ));
        if let Some(value) = filter.agent_id {
            query.push(" AND agent_id = ").push_bind(value);
        }
        if let Some(value) = filter.parent_context_id {
            query.push(" AND parent_context_id = ").push_bind(value);
        }
        if let Some(value) = filter.parent_session_id {
            query.push(" AND parent_session_id = ").push_bind(value);
        }
        if let Some(value) = filter.child_context_id {
            query.push(" AND child_context_id = ").push_bind(value);
        }
        if let Some(value) = filter.child_session_id {
            query.push(" AND child_session_id = ").push_bind(value);
        }
        if let Some(value) = filter.related_context_id {
            query
                .push(" AND (parent_context_id = ")
                .push_bind(value.clone())
                .push(" OR child_context_id = ")
                .push_bind(value)
                .push(")");
        }
        if let Some(value) = filter.related_session_id {
            query
                .push(" AND (parent_session_id = ")
                .push_bind(value.clone())
                .push(" OR child_session_id = ")
                .push_bind(value)
                .push(")");
        }
        if !filter.related_context_ids.is_empty() {
            query.push(" AND (parent_context_id IN (");
            {
                let mut separated = query.separated(", ");
                for context_id in &filter.related_context_ids {
                    separated.push_bind(context_id);
                }
            }
            query.push(") OR child_context_id IN (");
            {
                let mut separated = query.separated(", ");
                for context_id in &filter.related_context_ids {
                    separated.push_bind(context_id);
                }
            }
            query.push("))");
        }
        if !filter.statuses.is_empty() {
            query.push(" AND status IN (");
            let mut separated = query.separated(", ");
            for status in filter.statuses {
                separated.push_bind(status.as_str());
            }
            separated.push_unseparated(")");
        } else if !filter.include_terminal {
            query.push(" AND status IN ('queued', 'running')");
        }
        match (filter.after_updated_at, filter.after_id) {
            (Some(updated_at), Some(id)) => {
                let updated_at = updated_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
                if filter.newest_first {
                    query
                        .push(" AND (updated_at < ")
                        .push_bind(updated_at.clone())
                        .push(" OR (updated_at = ")
                        .push_bind(updated_at)
                        .push(" AND id > ")
                        .push_bind(id)
                        .push("))");
                } else {
                    query
                        .push(" AND (updated_at > ")
                        .push_bind(updated_at.clone())
                        .push(" OR (updated_at = ")
                        .push_bind(updated_at)
                        .push(" AND id > ")
                        .push_bind(id)
                        .push("))");
                }
            }
            (None, None) => {}
            _ => return Err("Delegation keyset cursor 必须同时包含 updated_at 与 id".into()),
        }
        query.push(if filter.newest_first {
            " ORDER BY updated_at DESC, id"
        } else {
            " ORDER BY updated_at, id"
        });
        if let Some(limit) = filter.limit {
            query.push(" LIMIT ").push_bind(i64::try_from(limit)?);
        }
        Ok(query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(delegation_from_row)
            .collect())
    }

    async fn update_delegation_status(
        &self,
        id: &str,
        status: DelegationStatus,
        result_event_id: Option<&str>,
    ) -> Result<Option<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            "UPDATE delegations SET status = ?, result_event_id = COALESCE(?, result_event_id), updated_at = ? WHERE id = ? AND status IN ('queued', 'running') RETURNING *",
        )
        .bind(status.as_str())
        .bind(result_event_id)
        .bind(now)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(updated.as_ref().map(delegation_from_row))
    }

    async fn commit_delegation_result(
        &self,
        id: &str,
        event: &Event,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .commit_routed_delegation_result(id, event.clone())
            .await?
            .is_some())
    }

    async fn commit_routed_delegation_result(
        &self,
        id: &str,
        mut result: Event,
    ) -> Result<Option<Event>, Box<dyn std::error::Error + Send + Sync>> {
        use crate::memory::delegation_return;
        let event = &result;
        let mut tx = self.pool.begin().await?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // The first statement must be a write. Starting with SELECT creates a deferred read
        // snapshot which cannot always be upgraded while the child Activation is committing its
        // terminal outcome, yielding SQLITE_BUSY instead of honoring busy_timeout.
        let updated = sqlx::query(
            r#"UPDATE delegations
               SET status = ?, result_event_id = ?, updated_at = ?
               WHERE id = ? AND status IN ('queued', 'running')"#,
        )
        .bind(DelegationStatus::from_result_event(event).as_str())
        .bind(&event.id)
        .bind(&now)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            let exists =
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM delegations WHERE id = ?")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?
                    > 0;
            tx.commit().await?;
            return if exists {
                Ok(None)
            } else {
                Err(format!("Delegation '{id}' 不存在").into())
            };
        }
        let row = sqlx::query(
            "SELECT id, agent_id, parent_context_id, parent_session_id, child_context_id, child_session_id, initiating_principal_id, task, success_when, context_scope, status, result_event_id, created_at, updated_at FROM delegations WHERE id = ?",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        let delegation = delegation_from_row(&row);
        if delegation.context_scope == "cognitive_sealed"
            && delegation.status == DelegationStatus::Completed
        {
            crate::orchestrator::context::cognitive_version::verify_sqlite_fork_delivery(
                &self.version_workspace,
                &mut tx,
                &delegation,
                event,
            )
            .await?;
        }
        let event_context_id = event.payload.get("context_id").and_then(JsonValue::as_str);
        let event_session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
        if event_context_id != Some(delegation.parent_context_id.as_str())
            || event_session_id != Some(delegation.parent_session_id.as_str())
        {
            tx.rollback().await?;
            return Err(
                format!("Delegation '{id}' 结果 Event 路由到错误的父 Context/Session").into(),
            );
        }
        if let Some(request_id) = delegation_return::request_id(&delegation, event) {
            let route =
                sqlx::query_as::<_, delegation_return::Parent>(delegation_return::LIVE_PARENT)
                    .bind(request_id)
                    .bind(id)
                    .fetch_optional(&mut *tx)
                    .await?;
            delegation_return::bind(&mut result, route);
        }
        let event = &result;
        if let Some(return_thread_id) = event.payload.get("thread_id").and_then(JsonValue::as_str) {
            let return_root_turn_id = event
                .payload
                .get("root_turn_id")
                .and_then(JsonValue::as_str)
                .ok_or("Attached Delegation 结果 Event 缺少 root_turn_id")?;
            let return_activation_id = event
                .payload
                .get("parent_activation_id")
                .and_then(JsonValue::as_str)
                .ok_or("Attached Delegation 结果 Event 缺少 parent_activation_id")?;
            let thread = sqlx::query(
                "SELECT agent_id, context_id, session_id, root_turn_id, status FROM threads WHERE id = ?",
            )
            .bind(return_thread_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                format!(
                    "Attached Delegation '{id}' return Thread '{return_thread_id}' 不存在"
                )
            })?;
            if thread.get::<String, _>("agent_id") != delegation.agent_id
                || thread.get::<String, _>("context_id") != delegation.parent_context_id
                || thread.get::<String, _>("session_id") != delegation.parent_session_id
                || thread.get::<String, _>("root_turn_id") != return_root_turn_id
            {
                tx.rollback().await?;
                return Err(format!(
                    "Attached Delegation '{id}' 结果 Event 的 return Thread 路由冲突"
                )
                .into());
            }
            let activation = sqlx::query(
                "SELECT context_id, session_id, root_turn_id, generation FROM thread_activations WHERE id = ?",
            )
            .bind(return_activation_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                format!(
                    "Attached Delegation '{id}' return Activation '{return_activation_id}' 不存在"
                )
            })?;
            if activation.get::<String, _>("context_id") != delegation.parent_context_id
                || activation.get::<String, _>("session_id") != delegation.parent_session_id
                || activation.get::<String, _>("root_turn_id") != return_root_turn_id
            {
                tx.rollback().await?;
                return Err(format!(
                    "Attached Delegation '{id}' 结果 Event 的 return Activation 路由冲突"
                )
                .into());
            }
            append_event_idempotent_in_transaction(&mut tx, event).await?;
            let thread_status: String = thread.get("status");
            if !matches!(thread_status.as_str(), "completed" | "failed" | "cancelled") {
                super::tx_helpers::append_direct_signal_at_generation(
                    &mut tx,
                    event,
                    return_thread_id,
                    Some(activation.get("generation")),
                )
                .await?;
            }
            tx.commit().await?;
            return Ok(Some(result));
        }
        let thread = ensure_thread_in_transaction(
            &mut tx,
            &NewThread {
                response_annotations: crate::memory::response_annotations_from_payload(
                    &event.payload,
                )?,
                model_alias: None,
                reasoning_effort: None,
                id: stable_thread_id(&event.id),
                agent_id: delegation.agent_id.clone(),
                context_id: delegation.parent_context_id.clone(),
                session_id: delegation.parent_session_id.clone(),
                initiating_principal_id: delegation.initiating_principal_id.clone(),
                root_turn_id: event.id.clone(),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::runtime("delegation-router"),
            },
        )
        .await?;
        append_event_idempotent_in_transaction(&mut tx, event).await?;
        append_direct_thread_signal_in_transaction(&mut tx, event, &thread.id).await?;
        tx.commit().await?;
        Ok(Some(result))
    }
}
