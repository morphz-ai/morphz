use super::*;

pub(super) fn validate_artifact_transfer_execution_shape(
    execution: &NewArtifactTransferExecution,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if execution.request_event.topic != "runtime/artifact_transfer_requested"
        || execution.request_event.event_type != "runtime_control"
    {
        return Err(
            "Artifact Transfer 必须由 runtime/artifact_transfer_requested Event 启动".into(),
        );
    }
    if execution.thread.kind != ThreadKind::Execution
        || execution.thread.executor_kind != "artifact_transfer"
    {
        return Err("Artifact Transfer 必须使用 Execution/artifact_transfer Thread".into());
    }
    let event_context = execution
        .request_event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str);
    let event_session = execution
        .request_event
        .payload
        .get("session_id")
        .and_then(JsonValue::as_str);
    let event_thread = execution
        .request_event
        .payload
        .get("thread_id")
        .and_then(JsonValue::as_str);
    if execution.activation.trigger_event_id != execution.request_event.id
        || execution.activation.root_turn_id != execution.thread.root_turn_id
        || execution.job.activation_id != execution.activation.id
        || execution.job.thread_id != execution.thread.id
        || execution.job.tool_name != crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME
        || execution.job.agent_id != execution.thread.agent_id
        || execution.job.context_id != execution.thread.context_id
        || execution.job.session_id != execution.thread.session_id
        || execution.activation.agent_id != execution.thread.agent_id
        || execution.activation.context_id != execution.thread.context_id
        || execution.activation.session_id != execution.thread.session_id
        || execution.job.initiating_principal_id != execution.thread.initiating_principal_id
        || execution.activation.initiating_principal_id != execution.thread.initiating_principal_id
        || event_context != Some(execution.thread.context_id.as_str())
        || event_session != Some(execution.thread.session_id.as_str())
        || event_thread != Some(execution.thread.id.as_str())
    {
        return Err("Artifact Transfer Event/Thread/Activation/Job 因果边界不一致".into());
    }
    Ok(())
}

pub(super) fn validate_sqlite_result_event(
    current: &ExecutionJobRecord,
    event: &Event,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let payload_str = |key: &str| event.payload.get(key).and_then(JsonValue::as_str);
    if payload_str("context_id") != Some(current.context_id.as_str())
        || payload_str("session_id") != Some(current.session_id.as_str())
        || payload_str("tool_call_id") != Some(current.tool_call_id.as_str())
        || payload_str("tool_name") != Some(current.tool_name.as_str())
        || payload_str("activation_id") != Some(current.activation_id.as_str())
        || payload_str("thread_id") != Some(current.thread_id.as_str())
        || event.topic != "chat/tool_output"
        || event.event_type != crate::event::TYPE_TOOL_OUTPUT
    {
        return Err(format!(
            "Execution Job '{}' 的结果 Event 路由或工具因果身份不匹配",
            current.id
        )
        .into());
    }
    Ok(())
}

pub(super) async fn verify_existing_sqlite_event(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(existing) = sqlx::query(
        "SELECT timestamp, actor, type, topic, context_id, session_id, payload FROM events WHERE id = ?",
    )
    .bind(&event.id)
    .fetch_optional(&mut **tx)
    .await?
    else {
        return Err(format!(
            "Execution Job 恢复只能使用已持久化 Event '{}'",
            event.id
        )
        .into());
    };
    let session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
    let context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .or(session_id);
    let stored_timestamp =
        DateTime::parse_from_rfc3339(&existing.get::<String, _>("timestamp"))?.with_timezone(&Utc);
    let stored_payload: JsonValue = serde_json::from_str(&existing.get::<String, _>("payload"))?;
    let same = stored_timestamp == event.timestamp
        && existing.get::<String, _>("actor") == event.actor
        && existing.get::<String, _>("type") == event.event_type
        && existing.get::<String, _>("topic") == event.topic
        && existing.get::<Option<String>, _>("context_id").as_deref() == context_id
        && existing.get::<Option<String>, _>("session_id").as_deref() == session_id
        && stored_payload == JsonValue::Object(event.payload.clone());
    if !same {
        return Err(format!(
            "Execution Job 恢复引用的 Event '{}' 与持久化事件内容不一致",
            event.id
        )
        .into());
    }
    Ok(())
}

pub(super) fn validate_new_approval_request(
    request: &NewApprovalRequest,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    for (field, value) in [
        ("id", request.id.as_str()),
        ("job_id", request.job_id.as_str()),
        ("request_digest", request.request_digest.as_str()),
        ("policy_digest", request.policy_digest.as_str()),
        ("justification", request.justification.as_str()),
    ] {
        if value.trim().is_empty() {
            return Err(format!("Approval {field} 不能为空").into());
        }
    }
    if !request.pending_status.is_pending() {
        return Err("Approval 首次创建只能使用 pending_auto 或 pending_human".into());
    }
    let stable_identity = stable_approval_identity(
        &request.job_id,
        &request.action,
        &request.requested,
        &request.policy_digest,
    )?;
    if request.id != stable_identity.approval_id
        || request.request_digest != stable_identity.request_digest
    {
        return Err("Approval id/request_digest 与规范化请求身份不一致".into());
    }
    Ok(())
}

pub(super) async fn ensure_approval_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    request: &NewApprovalRequest,
) -> Result<ApprovalMutation, Box<dyn std::error::Error + Send + Sync>> {
    validate_new_approval_request(request)?;
    let action_json = serde_json::to_string(&request.action)?;
    let requested_json = serde_json::to_string(&request.requested)?;

    let existing = sqlx::query(
        r#"SELECT * FROM approval_requests
           WHERE id = ? OR (job_id = ? AND request_digest = ? AND policy_digest = ?)
           ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
           LIMIT 1"#,
    )
    .bind(&request.id)
    .bind(&request.job_id)
    .bind(&request.request_digest)
    .bind(&request.policy_digest)
    .bind(&request.id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(row) = existing {
        let current = approval_from_row(&row)?;
        let immutable_match = current.id == request.id
            && current.job_id == request.job_id
            && current.request_digest == request.request_digest
            && current.policy_digest == request.policy_digest
            && current.action == request.action
            && current.requested == request.requested
            && current.justification == request.justification
            && (!current.status.is_pending()
                || current.status == request.pending_status
                || (current.status == ApprovalStatus::PendingHuman
                    && request.pending_status == ApprovalStatus::PendingAuto));
        return Ok(if immutable_match {
            ApprovalMutation::Existing(current)
        } else {
            ApprovalMutation::Conflict {
                current,
                reason: "Approval identity 或因果摘要已被不同请求占用".to_string(),
            }
        });
    }

    let job_status =
        sqlx::query_scalar::<_, String>("SELECT status FROM execution_jobs WHERE id = ?")
            .bind(&request.job_id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or("Approval 引用的 Execution Job 不存在")?;
    if parse_execution_job_status(&job_status)? != ExecutionJobStatus::WaitingApproval {
        return Err("Approval 只能绑定 waiting_approval Execution Job".into());
    }

    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let inserted = sqlx::query(
        r#"INSERT OR IGNORE INTO approval_requests
           (id, revision, job_id, request_digest, policy_digest, action_json,
            requested_json, justification, status, risk_tags_json,
            created_at, updated_at)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)"#,
    )
    .bind(&request.id)
    .bind(&request.job_id)
    .bind(&request.request_digest)
    .bind(&request.policy_digest)
    .bind(action_json)
    .bind(requested_json)
    .bind(&request.justification)
    .bind(request.pending_status.as_str())
    .bind(&now)
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    if inserted.rows_affected() != 1 {
        let row = sqlx::query(
            r#"SELECT * FROM approval_requests
               WHERE id = ? OR (job_id = ? AND request_digest = ? AND policy_digest = ?)
               LIMIT 1"#,
        )
        .bind(&request.id)
        .bind(&request.job_id)
        .bind(&request.request_digest)
        .bind(&request.policy_digest)
        .fetch_optional(&mut **tx)
        .await?;
        return Ok(match row {
            Some(row) => ApprovalMutation::Conflict {
                current: approval_from_row(&row)?,
                reason: "Approval 并发创建时身份或活动 Job 前置条件发生冲突".to_string(),
            },
            None => return Err("Approval 创建失败且无法读取冲突记录".into()),
        });
    }
    let created = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
        .bind(&request.id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(ApprovalMutation::Created(approval_from_row(&created)?))
}

pub(super) async fn approval_job_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    approval: &ApprovalRecord,
) -> Result<ExecutionJobRecord, Box<dyn std::error::Error + Send + Sync>> {
    let row = sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
        .bind(&approval.job_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| {
            format!(
                "Approval '{}' 引用的 Execution Job '{}' 不存在",
                approval.id, approval.job_id
            )
        })?;
    execution_job_from_row(&row)
}

async fn escalation_event_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    approval: &ApprovalRecord,
    replay: bool,
) -> Result<Event, Box<dyn std::error::Error + Send + Sync>> {
    let row = sqlx::query(
        "SELECT j.*, a.root_turn_id AS approval_root FROM execution_jobs j \
         JOIN thread_activations a ON a.id = j.activation_id \
           AND a.context_id = j.context_id AND a.session_id = j.session_id \
         WHERE j.id = ?",
    )
    .bind(&approval.job_id)
    .fetch_one(&mut **tx)
    .await?;
    let job = execution_job_from_row(&row)?;
    let mut event = approval_escalation_event(approval, &job, row.try_get("approval_root")?);
    // Exact retries must compare against the immutable projection originally
    // committed. A missing audit event is repaired with the full route.
    if replay
        && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM events WHERE id = ? AND root_turn_id IS NULL)",
        )
        .bind(&event.id)
        .fetch_one(&mut **tx)
        .await?
    {
        event.payload.remove("root_turn_id");
    }
    Ok(event)
}

#[async_trait::async_trait]
impl ApprovalStore for SqliteStore {
    async fn get_principal_approval(
        &self,
        authority: &crate::memory::ApprovalDecisionAuthority,
        id: &str,
    ) -> Result<Option<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            r#"SELECT a.* FROM approval_requests a
               JOIN execution_jobs j ON j.id = a.job_id
               JOIN sessions s ON s.id = j.session_id
               JOIN session_principal_bindings b ON b.session_id = s.id
               WHERE a.id = ? AND s.id = ? AND b.principal_id = ?
                 AND b.unbound_at IS NULL AND s.status = 'active'
                 AND j.initiating_principal_id = b.principal_id"#,
        )
        .bind(id)
        .bind(&authority.session_id)
        .bind(&authority.principal_id)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(approval_from_row).transpose()
    }
    async fn list_principal_pending_approvals(
        &self,
        authority: &crate::memory::ApprovalDecisionAuthority,
        limit: usize,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut query = crate::memory::approval_page::scoped_query!(
            sqlx::Sqlite,
            None,
            Some(authority),
            None,
            limit
        )?;
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(approval_from_row).collect()
    }
    async fn read_execution_pending_approval_page(
        &self,
        scope: &crate::memory::approval_page::ExecutionApprovalScope,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::approval_page::PendingApprovalRecordsPage,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        let limit = limit.clamp(1, 200);
        let mut q =
            crate::memory::approval_page::execution_query!(sqlx::Sqlite, scope, cursor, limit)?;
        let mut rows = q.build().fetch_all(&self.pool).await?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = if has_more {
            rows.last().map(|r| {
                scope.wrap(
                    crate::memory::directory::DirectoryCursor {
                        sort_at: r.get("created_at"),
                        id: r.get("id"),
                    }
                    .encode(),
                )
            })
        } else {
            None
        };
        let records = rows
            .iter()
            .map(approval_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(crate::memory::approval_page::PendingApprovalRecordsPage {
            records,
            has_more,
            next_cursor,
        })
    }
    async fn read_principal_pending_approval_page(
        &self,
        authority: &crate::memory::ApprovalDecisionAuthority,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::memory::PendingApprovalRecordsPage, Box<dyn std::error::Error + Send + Sync>>
    {
        let limit = limit.clamp(1, 200);
        let mut query = crate::memory::approval_page::scoped_query!(
            sqlx::Sqlite,
            None,
            Some(authority),
            cursor,
            limit + 1
        )?;
        let mut rows = query.build().fetch_all(&self.pool).await?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = if has_more {
            rows.last().map(|row| {
                crate::memory::directory::DirectoryCursor {
                    sort_at: row.get("created_at"),
                    id: row.get("id"),
                }
                .encode()
            })
        } else {
            None
        };
        Ok(crate::memory::PendingApprovalRecordsPage {
            records: rows
                .iter()
                .map(approval_from_row)
                .collect::<Result<Vec<_>, _>>()?,
            has_more,
            next_cursor,
        })
    }

    async fn ensure_approval_request(
        &self,
        request: NewApprovalRequest,
    ) -> Result<ApprovalMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mut tx = self.pool.begin().await?;
        let result = ensure_approval_in_transaction(&mut tx, &request).await?;
        tx.commit().await?;
        Ok(result)
    }

    async fn get_approval(
        &self,
        id: &str,
    ) -> Result<Option<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(approval_from_row)
            .transpose()
    }

    async fn read_filtered_pending_approval_page(
        &self,
        cursor: Option<&str>,
        limit: usize,
        human_only: bool,
    ) -> Result<crate::memory::PendingApprovalRecordsPage, Box<dyn std::error::Error + Send + Sync>>
    {
        let limit = limit.clamp(1, 200);
        let mut query =
            crate::memory::approval_page::pending_query!(sqlx::Sqlite, cursor, limit, human_only)?;
        let mut rows = query.build().fetch_all(&self.pool).await?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = has_more
            .then(|| {
                rows.last().map(|row| {
                    let cursor = crate::memory::directory::DirectoryCursor {
                        sort_at: row.get("created_at"),
                        id: row.get("id"),
                    };
                    crate::memory::approval_page::pending_cursor(cursor.encode(), human_only)
                })
            })
            .flatten();
        Ok(crate::memory::PendingApprovalRecordsPage {
            records: rows
                .iter()
                .map(approval_from_row)
                .collect::<Result<Vec<_>, _>>()?,
            has_more,
            next_cursor,
        })
    }

    async fn list_approvals(
        &self,
        filter: ApprovalFilter,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if filter.limit == Some(0) {
            return Ok(Vec::new());
        }
        let mut query =
            QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM approval_requests WHERE 1=1");
        if let Some(job_id) = filter.job_id {
            query.push(" AND job_id = ").push_bind(job_id);
        }
        if let Some(status) = filter.status {
            query.push(" AND status = ").push_bind(status.as_str());
        }
        if filter.pending_only {
            query.push(" AND status IN ('pending_auto', 'pending_human')");
        }
        query.push(" ORDER BY created_at, id");
        if let Some(limit) = filter.limit {
            let limit =
                i64::try_from(limit).map_err(|_| "Approval 查询上限超出 SQLite INTEGER 范围")?;
            query.push(" LIMIT ").push_bind(limit);
        }
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(approval_from_row).collect()
    }

    async fn list_context_approvals(
        &self,
        context_id: &str,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT approval_requests.*
               FROM approval_requests
               INNER JOIN execution_jobs
                 ON execution_jobs.id = approval_requests.job_id
               WHERE execution_jobs.context_id = ?
               ORDER BY approval_requests.created_at, approval_requests.id"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(approval_from_row).collect()
    }

    async fn list_context_pending_approvals(
        &self,
        context_id: &str,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT approval_requests.*
               FROM approval_requests
               INNER JOIN execution_jobs
                 ON execution_jobs.id = approval_requests.job_id
               WHERE execution_jobs.context_id = ?
                 AND approval_requests.status IN ('pending_auto', 'pending_human')
               ORDER BY approval_requests.created_at, approval_requests.id"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(approval_from_row).collect()
    }

    async fn list_context_pending_approvals_bounded(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut query = crate::memory::approval_page::scoped_query!(
            sqlx::Sqlite,
            Some(context_id),
            None,
            None,
            limit
        )?;
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(approval_from_row).collect()
    }

    async fn count_context_pending_approvals(
        &self,
        context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        Ok(usize::try_from(
            sqlx::query_scalar::<_, i64>(
                r#"SELECT COUNT(*) FROM approval_requests
                   INNER JOIN execution_jobs ON execution_jobs.id = approval_requests.job_id
                   INNER JOIN thread_activations ON thread_activations.id = execution_jobs.activation_id
                   INNER JOIN threads ON threads.id = execution_jobs.thread_id
                   WHERE execution_jobs.context_id = ?
                     AND approval_requests.status IN ('pending_auto', 'pending_human')
                     AND execution_jobs.status IN ('queued', 'waiting_approval', 'running')
                     AND thread_activations.status IN ('queued', 'running')
                     AND threads.status = 'open'"#,
            )
            .bind(context_id)
            .fetch_one(&self.pool)
            .await?,
        )?)
    }

    async fn list_job_approvals(
        &self,
        context_id: &str,
        job_ids: &[String],
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for ids in job_ids.chunks(64) {
            if ids.is_empty() {
                continue;
            }
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
            for (index, id) in ids.iter().enumerate() {
                if index > 0 {
                    query.push(" UNION ALL ");
                }
                query.push("SELECT * FROM (SELECT a.* FROM approval_requests a JOIN execution_jobs j ON j.id=a.job_id WHERE j.context_id=").push_bind(context_id).push(" AND a.job_id=").push_bind(id).push(" ORDER BY a.created_at DESC,a.id DESC LIMIT 1) approval_head");
            }
            let rows = query.build().fetch_all(&self.pool).await?;
            records.extend(
                rows.iter()
                    .map(approval_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        Ok(records)
    }

    async fn commit_approval_escalation_to_human(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ApprovalAuditCommit, Box<dyn std::error::Error + Send + Sync>> {
        let reason = reason.trim();
        if reason.is_empty() {
            return Err("Approval escalation reason must not be empty".into());
        }
        let reason = reason.chars().take(100_000).collect::<String>();
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        let Some(row) = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::NotFound,
                event_created: false,
                event: None,
            });
        };
        let current = approval_from_row(&row)?;
        if current.status == ApprovalStatus::PendingHuman {
            let event = escalation_event_in_tx(&mut tx, &current, true).await?;
            let event_created = append_event_idempotent_in_transaction(&mut tx, &event).await?;
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Existing(current),
                event_created,
                event: Some(event),
            });
        }
        if current.revision != expected_revision {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Conflict {
                    current,
                    reason: "Approval escalation revision changed".to_string(),
                },
                event_created: false,
                event: None,
            });
        }
        if current.status != ApprovalStatus::PendingAuto {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Rejected {
                    current,
                    reason: "Only a pending automatic Approval can be escalated".to_string(),
                },
                event_created: false,
                event: None,
            });
        }
        let expected_sql = i64::try_from(expected_revision)
            .map_err(|_| "Approval revision exceeds SQLite INTEGER range")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE approval_requests
               SET revision = revision + 1, status = 'pending_human',
                   last_error = ?, updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'pending_auto'"#,
        )
        .bind(&reason)
        .bind(&now)
        .bind(id)
        .bind(expected_sql)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(ApprovalAuditCommit {
                mutation: approval_mutation_failure(
                    self,
                    id,
                    expected_revision,
                    "Approval escalation precondition no longer holds",
                )
                .await?,
                event_created: false,
                event: None,
            });
        }
        let row = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        let updated = approval_from_row(&row)?;
        let event = escalation_event_in_tx(&mut tx, &updated, false).await?;
        let event_created = append_event_idempotent_in_transaction(&mut tx, &event).await?;
        tx.commit().await?;
        Ok(ApprovalAuditCommit {
            mutation: ApprovalMutation::Updated(updated),
            event_created,
            event: Some(event),
        })
    }

    async fn commit_authorized_approval_decision(
        &self,
        id: &str,
        expected_revision: u64,
        decision: ApprovalResolution,
        authority: Option<crate::memory::ApprovalDecisionAuthority>,
    ) -> Result<ApprovalAuditCommit, Box<dyn std::error::Error + Send + Sync>> {
        let rationale = decision.rationale().trim();
        if rationale.is_empty() {
            return Err("Approval decision rationale 不能为空".into());
        }
        let rationale = rationale.chars().take(100_000).collect::<String>();
        let risk_tags = decision.risk_tags().to_vec();
        let risk_tags_json = serde_json::to_string(&risk_tags)?;
        let target_status = decision.status();
        // A human decision can be committed by the HTTP control plane while
        // the owning Activation is still waiting in another task. Both sides
        // then replay this same atomic authority boundary. A deferred read
        // transaction can observe the decision and subsequently fail its
        // idempotent Event INSERT with SQLITE_BUSY_SNAPSHOT if another writer
        // commits between those statements. Acquire SQLite's writer slot
        // before the first read so the replay observes one serial history.
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        if let Some(authority) = &authority {
            let authorized: bool = sqlx::query_scalar(
                r#"SELECT EXISTS(SELECT 1 FROM approval_requests a
                   JOIN execution_jobs j ON j.id = a.job_id
                   JOIN sessions s ON s.id = j.session_id
                   JOIN session_principal_bindings b ON b.session_id = s.id
                   WHERE a.id = ? AND s.id = ? AND b.principal_id = ?
                     AND b.unbound_at IS NULL AND s.status = 'active'
                     AND j.initiating_principal_id = b.principal_id)"#,
            )
            .bind(id)
            .bind(&authority.session_id)
            .bind(&authority.principal_id)
            .fetch_one(&mut *tx)
            .await?;
            if !authorized {
                tx.commit().await?;
                return Ok(ApprovalAuditCommit {
                    mutation: ApprovalMutation::NotFound,
                    event_created: false,
                    event: None,
                });
            }
        }
        let Some(row) = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::NotFound,
                event_created: false,
                event: None,
            });
        };
        let current = approval_from_row(&row)?;
        if authority.is_some() && current.status == ApprovalStatus::PendingAuto {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Rejected {
                    current,
                    reason: "Approval is not awaiting a human decision".into(),
                },
                event_created: false,
                event: None,
            });
        }
        let exact_replay = current.status == target_status
            && current.rationale.as_deref() == Some(rationale.as_str())
            && current.risk_tags == risk_tags;
        if exact_replay {
            let job = approval_job_in_transaction(&mut tx, &current).await?;
            let event = approval_decision_event(&current, &job);
            let event_created = append_event_idempotent_in_transaction(&mut tx, &event).await?;
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Existing(current),
                event_created,
                event: Some(event),
            });
        }
        if current.revision != expected_revision {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Conflict {
                    current,
                    reason: "Approval decision revision 已变化".to_string(),
                },
                event_created: false,
                event: None,
            });
        }
        if !current.status.is_pending() {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Rejected {
                    current,
                    reason: "Approval 已有不同决定或已取消，不能覆盖".to_string(),
                },
                event_created: false,
                event: None,
            });
        }
        if authority.is_some() {
            let waiting: bool = sqlx::query_scalar(
                r#"SELECT EXISTS(SELECT 1 FROM execution_jobs j
                   JOIN threads t ON t.id = j.thread_id
                   JOIN thread_activations activation ON activation.id = j.activation_id
                   WHERE j.id = ? AND j.status = 'waiting_approval'
                     AND t.status = 'open' AND activation.status IN ('queued', 'running'))"#,
            )
            .bind(&current.job_id)
            .fetch_one(&mut *tx)
            .await?;
            if !waiting {
                tx.commit().await?;
                return Ok(ApprovalAuditCommit {
                    mutation: ApprovalMutation::Rejected {
                        current,
                        reason: "The approving execution is no longer waiting".into(),
                    },
                    event_created: false,
                    event: None,
                });
            }
        }
        let grant_id = if target_status == ApprovalStatus::Allowed {
            Some(stable_grant_id(
                &current.id,
                &current.request_digest,
                &current.policy_digest,
            )?)
        } else {
            None
        };
        let expected_sql = i64::try_from(expected_revision)
            .map_err(|_| "Approval revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE approval_requests
               SET revision = revision + 1, status = ?, rationale = ?,
                   risk_tags_json = ?, grant_id = ?, last_error = NULL,
                   updated_at = ?, decided_at = ?
               WHERE id = ? AND revision = ?
                 AND status IN ('pending_auto', 'pending_human')"#,
        )
        .bind(target_status.as_str())
        .bind(&rationale)
        .bind(risk_tags_json)
        .bind(grant_id)
        .bind(&now)
        .bind(&now)
        .bind(id)
        .bind(expected_sql)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(ApprovalAuditCommit {
                mutation: approval_mutation_failure(
                    self,
                    id,
                    expected_revision,
                    "Approval decision 前置条件不再成立",
                )
                .await?,
                event_created: false,
                event: None,
            });
        }
        let updated = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        let updated = approval_from_row(&updated)?;
        let job = approval_job_in_transaction(&mut tx, &updated).await?;
        let event = approval_decision_event(&updated, &job);
        let event_created = append_event_idempotent_in_transaction(&mut tx, &event).await?;
        tx.commit().await?;
        Ok(ApprovalAuditCommit {
            mutation: ApprovalMutation::Updated(updated),
            event_created,
            event: Some(event),
        })
    }

    async fn commit_approval_cancellation(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ApprovalAuditCommit, Box<dyn std::error::Error + Send + Sync>> {
        let reason = reason.trim();
        if reason.is_empty() {
            return Err("Approval cancel reason 不能为空".into());
        }
        let reason = reason.chars().take(100_000).collect::<String>();
        // Cancellation repair and a live owner can race at the same
        // read-to-write boundary. Serialize it before the first read too.
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        let Some(row) = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::NotFound,
                event_created: false,
                event: None,
            });
        };
        let current = approval_from_row(&row)?;
        if current.status == ApprovalStatus::Cancelled
            && current.cancel_reason.as_deref() == Some(reason.as_str())
        {
            let job = approval_job_in_transaction(&mut tx, &current).await?;
            let event = approval_decision_event(&current, &job);
            let event_created = append_event_idempotent_in_transaction(&mut tx, &event).await?;
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Existing(current),
                event_created,
                event: Some(event),
            });
        }
        if current.revision != expected_revision {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Conflict {
                    current,
                    reason: "Approval cancellation revision 已变化".to_string(),
                },
                event_created: false,
                event: None,
            });
        }
        let cancellable = current.status.is_pending()
            || (current.status == ApprovalStatus::Allowed && current.grant_consumed_at.is_none());
        if !cancellable {
            tx.commit().await?;
            return Ok(ApprovalAuditCommit {
                mutation: ApprovalMutation::Rejected {
                    current,
                    reason: "Approval 已拒绝、已取消或授权已消费，不能取消".to_string(),
                },
                event_created: false,
                event: None,
            });
        }
        let expected_sql = i64::try_from(expected_revision)
            .map_err(|_| "Approval revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE approval_requests
               SET revision = revision + 1, status = 'cancelled', grant_id = NULL,
                   cancel_reason = ?, updated_at = ?, cancelled_at = ?
               WHERE id = ? AND revision = ?
                 AND (status IN ('pending_auto', 'pending_human')
                      OR (status = 'allowed' AND grant_consumed_at IS NULL))"#,
        )
        .bind(&reason)
        .bind(&now)
        .bind(&now)
        .bind(id)
        .bind(expected_sql)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(ApprovalAuditCommit {
                mutation: approval_mutation_failure(
                    self,
                    id,
                    expected_revision,
                    "Approval cancellation 前置条件不再成立",
                )
                .await?,
                event_created: false,
                event: None,
            });
        }
        let updated = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        let updated = approval_from_row(&updated)?;
        let job = approval_job_in_transaction(&mut tx, &updated).await?;
        let event = approval_decision_event(&updated, &job);
        let event_created = append_event_idempotent_in_transaction(&mut tx, &event).await?;
        tx.commit().await?;
        Ok(ApprovalAuditCommit {
            mutation: ApprovalMutation::Updated(updated),
            event_created,
            event: Some(event),
        })
    }
}

pub(super) async fn insert_lease<'a>(
    executor: impl sqlx::Executor<'a, Database = sqlx::Sqlite>,
    lease: &NewCapabilityLease,
) -> Result<u64, Box<dyn std::error::Error + Send + Sync>> {
    for (field, value) in [
        ("id", lease.id.as_str()),
        ("principal_id", lease.principal_id.as_str()),
        ("agent_id", lease.agent_id.as_str()),
        ("session_id", lease.session_id.as_str()),
        ("thread_id", lease.thread_id.as_str()),
        ("scope_id", lease.scope_id.as_str()),
        ("target_id", lease.target_id.as_str()),
        ("policy_digest", lease.policy_digest.as_str()),
    ] {
        if value.trim().is_empty() {
            return Err(format!("Capability Lease {field} 不能为空").into());
        }
    }
    if lease.capabilities.is_empty()
        || lease
            .capabilities
            .iter()
            .any(|value| value.trim().is_empty())
    {
        return Err("Capability Lease 至少需要一个非空 capability".into());
    }
    let now = Utc::now();
    if lease.expires_at <= now {
        return Err("Capability Lease expires_at 必须晚于当前时间".into());
    }
    let capabilities_json = serde_json::to_string(&lease.capabilities)?;
    let requested_json = serde_json::to_string(&lease.requested)?;
    let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let inserted = sqlx::query(
            r#"INSERT OR IGNORE INTO capability_leases
               (id, revision, principal_id, agent_id, scope, session_id, thread_id, scope_id, target_id,
                capabilities_json, requested_json, policy_digest, status,
                issued_by_approval_id, issued_at, expires_at, updated_at)
               VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)"#,
        )
        .bind(&lease.id)
        .bind(&lease.principal_id)
        .bind(&lease.agent_id)
        .bind(lease.scope.as_str())
        .bind(&lease.session_id)
        .bind(&lease.thread_id)
        .bind(&lease.scope_id)
        .bind(&lease.target_id)
        .bind(&capabilities_json)
        .bind(&requested_json)
        .bind(&lease.policy_digest)
        .bind(&lease.issued_by_approval_id)
        .bind(&now)
        .bind(
            lease
                .expires_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .bind(&now)
        .execute(executor)
        .await?;
    Ok(inserted.rows_affected())
}

#[async_trait::async_trait]
impl CapabilityLeaseStore for SqliteStore {
    async fn ensure_capability_lease(
        &self,
        lease: NewCapabilityLease,
    ) -> Result<CapabilityLeaseMutation, Box<dyn std::error::Error + Send + Sync>> {
        let inserted = insert_lease(&self.pool, &lease).await?;
        let current = self
            .get_capability_lease(&lease.id)
            .await?
            .ok_or("Capability Lease insert 后不可见")?;
        let exact = current.principal_id == lease.principal_id
            && current.agent_id == lease.agent_id
            && current.scope == lease.scope
            && current.session_id == lease.session_id
            && current.thread_id == lease.thread_id
            && current.scope_id == lease.scope_id
            && current.target_id == lease.target_id
            && current.capabilities == lease.capabilities
            && current.requested == lease.requested
            && current.policy_digest == lease.policy_digest
            && current.issued_by_approval_id == lease.issued_by_approval_id
            && current.expires_at == lease.expires_at;
        if !exact {
            return Ok(CapabilityLeaseMutation::Conflict { current });
        }
        if inserted == 1 {
            Ok(CapabilityLeaseMutation::Created(current))
        } else {
            Ok(CapabilityLeaseMutation::Existing(current))
        }
    }

    async fn get_capability_lease(
        &self,
        id: &str,
    ) -> Result<Option<CapabilityLeaseRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM capability_leases WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(capability_lease_from_row)
            .transpose()
    }

    async fn get_owned_capability_lease(
        &self,
        lease_id: &str,
        principal_id: &str,
    ) -> Result<Option<CapabilityLeaseRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM capability_leases WHERE id=? AND principal_id=?")
            .bind(lease_id)
            .bind(principal_id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(capability_lease_from_row)
            .transpose()
    }
    async fn list_capability_leases(
        &self,
        filter: CapabilityLeaseFilter,
    ) -> Result<Vec<CapabilityLeaseRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if filter.limit == Some(0) {
            return Ok(Vec::new());
        }
        let mut query =
            QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM capability_leases WHERE 1=1");
        if let Some(value) = filter.principal_id {
            query.push(" AND principal_id = ").push_bind(value);
        }
        if let Some(value) = filter.agent_id {
            query.push(" AND agent_id = ").push_bind(value);
        }
        if let Some(value) = filter.scope {
            query.push(" AND scope = ").push_bind(value.as_str());
        }
        if let Some(value) = filter.session_id {
            query.push(" AND session_id = ").push_bind(value);
        }
        if let Some(value) = filter.thread_id {
            query.push(" AND thread_id = ").push_bind(value);
        }
        if let Some(value) = filter.scope_id {
            query.push(" AND scope_id = ").push_bind(value);
        }
        if let Some(value) = filter.target_id {
            query.push(" AND target_id = ").push_bind(value);
        }
        if let Some(value) = filter.capability {
            query
                .push(" AND EXISTS (SELECT 1 FROM json_each(capabilities_json) WHERE value = ")
                .push_bind(value)
                .push(")");
        }
        if let Some(active_at) = filter.active_at {
            query
                .push(" AND status = 'active' AND expires_at > ")
                .push_bind(active_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        }
        query.push(" ORDER BY issued_at DESC, id");
        if let Some(limit) = filter.limit {
            query.push(" LIMIT ").push_bind(i64::try_from(limit)?);
        }
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(capability_lease_from_row).collect()
    }

    async fn revoke_capability_lease(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<CapabilityLeaseMutation, Box<dyn std::error::Error + Send + Sync>> {
        let reason = reason.trim();
        if reason.is_empty() {
            return Err("Capability Lease revoke reason 不能为空".into());
        }
        let Some(current) = self.get_capability_lease(id).await? else {
            return Ok(CapabilityLeaseMutation::NotFound);
        };
        if current.status == CapabilityLeaseStatus::Revoked
            && current.revoke_reason.as_deref() == Some(reason)
        {
            return Ok(CapabilityLeaseMutation::Existing(current));
        }
        if current.revision != expected_revision || current.status != CapabilityLeaseStatus::Active
        {
            return Ok(CapabilityLeaseMutation::Conflict { current });
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE capability_leases
               SET revision = revision + 1, status = 'revoked', revoke_reason = ?,
                   revoked_at = ?, updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'active'"#,
        )
        .bind(reason)
        .bind(&now)
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        let updated = self
            .get_capability_lease(id)
            .await?
            .ok_or("Capability Lease revoke 后不可见")?;
        if result.rows_affected() == 1 {
            Ok(CapabilityLeaseMutation::Updated(updated))
        } else {
            Ok(CapabilityLeaseMutation::Conflict { current: updated })
        }
    }

    async fn restrict_capability_lease(
        &self,
        id: &str,
        expected_revision: u64,
        restriction: CapabilityLeaseRestriction,
    ) -> Result<CapabilityLeaseMutation, Box<dyn std::error::Error + Send + Sync>> {
        let Some(current) = self.get_capability_lease(id).await? else {
            return Ok(CapabilityLeaseMutation::NotFound);
        };
        if current.status != CapabilityLeaseStatus::Active {
            return Ok(CapabilityLeaseMutation::Conflict { current });
        }
        if current.requested == restriction.requested
            && current.expires_at == restriction.expires_at
        {
            return Ok(CapabilityLeaseMutation::Existing(current));
        }
        if current.revision != expected_revision {
            return Ok(CapabilityLeaseMutation::Conflict { current });
        }
        let current_delta: crate::approval::CapabilityDelta =
            serde_json::from_value(current.requested.clone())?;
        let restricted_delta: crate::approval::CapabilityDelta =
            serde_json::from_value(restriction.requested.clone())?;
        if restricted_delta.is_empty() {
            return Err("Capability Lease restriction cannot remove every permission; revoke the rule instead".into());
        }
        let target = self
            .get_execution_target(&current.target_id)
            .await?
            .ok_or("Capability Lease Target does not exist")?;
        if !restricted_delta.is_subset_of_for_target(&current_delta, &target) {
            return Err("Capability Lease adjustment cannot expand its permission boundary".into());
        }
        let now = Utc::now();
        if restriction.expires_at <= now || restriction.expires_at > current.expires_at {
            return Err(
                "Capability Lease adjustment may only shorten a still-future expiry".into(),
            );
        }
        let requested_json = serde_json::to_string(&restriction.requested)?;
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE capability_leases
               SET revision = revision + 1, requested_json = ?, expires_at = ?, updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'active'"#,
        )
        .bind(requested_json)
        .bind(
            restriction
                .expires_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        let updated = self
            .get_capability_lease(id)
            .await?
            .ok_or("Capability Lease adjustment was not visible")?;
        if result.rows_affected() == 1 {
            Ok(CapabilityLeaseMutation::Updated(updated))
        } else {
            Ok(CapabilityLeaseMutation::Conflict { current: updated })
        }
    }
}

pub(super) fn validate_approval_request_event(
    event: &Event,
    job: &NewExecutionJob,
    approval: &NewApprovalRequest,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    crate::approval_authority::validate_approval_request_event(event, job.into(), approval)
}

pub(super) fn validate_persisted_approval_authority(
    approval: &ApprovalRecord,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let identity = stable_approval_identity(
        &approval.job_id,
        &approval.action,
        &approval.requested,
        &approval.policy_digest,
    )?;
    if identity.approval_id != approval.id || identity.request_digest != approval.request_digest {
        return Err(format!("Approval '{}' 的持久化身份摘要已损坏", approval.id).into());
    }
    if let Some(grant_id) = approval.grant_id.as_deref() {
        let expected = stable_grant_id(
            &approval.id,
            &approval.request_digest,
            &approval.policy_digest,
        )?;
        if grant_id != expected {
            return Err(format!("Approval '{}' 的 Grant 摘要已损坏", approval.id).into());
        }
    }
    Ok(())
}

#[async_trait::async_trait]
impl ExecutionApprovalStore for SqliteStore {
    async fn ensure_execution_job_with_approval(
        &self,
        job: NewExecutionJob,
        approval: NewApprovalRequest,
        request_event: &Event,
    ) -> Result<ExecutionApprovalMutation, Box<dyn std::error::Error + Send + Sync>> {
        if !job.requires_approval {
            return Err("原子 Approval 创建要求 Execution Job.requires_approval=true".into());
        }
        if approval.job_id != job.id {
            return Err("Approval job_id 与 Execution Job id 不一致".into());
        }
        validate_new_execution_job(&job)?;
        validate_new_approval_request(&approval)?;
        validate_approval_request_event(request_event, &job, &approval)?;

        let mut tx = self.pool.begin().await?;
        let (job_record, job_created) = ensure_execution_job_in_transaction(&mut tx, &job).await?;
        let approval_mutation = ensure_approval_in_transaction(&mut tx, &approval).await?;
        let (approval_record, approval_created) = match approval_mutation {
            ApprovalMutation::Created(record) => (record, true),
            ApprovalMutation::Existing(record) => (record, false),
            ApprovalMutation::Conflict { current, reason } => {
                tx.rollback().await?;
                return Ok(ExecutionApprovalMutation::Conflict {
                    job: (!job_created).then_some(job_record),
                    approval: Some(current),
                    reason,
                });
            }
            ApprovalMutation::Rejected { current, reason } => {
                tx.rollback().await?;
                return Ok(ExecutionApprovalMutation::Rejected {
                    job: (!job_created).then_some(job_record),
                    approval: Some(current),
                    reason,
                });
            }
            ApprovalMutation::Updated(_) | ApprovalMutation::NotFound => {
                tx.rollback().await?;
                return Err("Approval ensure 返回了不可能的状态".into());
            }
        };
        let event_created = append_event_idempotent_in_transaction(&mut tx, request_event).await?;
        tx.commit().await?;

        if job_created || approval_created || event_created {
            Ok(ExecutionApprovalMutation::Created {
                job: job_record,
                approval: approval_record,
            })
        } else {
            Ok(ExecutionApprovalMutation::Existing {
                job: job_record,
                approval: approval_record,
            })
        }
    }

    async fn claim_execution_job_with_grant(
        &self,
        job_id: &str,
        expected_job_revision: u64,
        approval_id: &str,
        expected_approval_revision: u64,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ExecutionApprovalMutation, Box<dyn std::error::Error + Send + Sync>> {
        for (field, value) in [
            ("job_id", job_id),
            ("approval_id", approval_id),
            ("worker_id", worker_id),
            ("claim_token", claim_token),
        ] {
            if value.trim().is_empty() {
                return Err(format!("Grant claim {field} 不能为空").into());
            }
        }
        let now = Utc::now();
        if lease_expires_at <= now {
            return Err("Grant claim lease 必须在未来".into());
        }

        let mut tx = self.pool.begin().await?;
        // Acquire SQLite's single-writer slot before creating a deferred read
        // snapshot. Two Runtime workers may race to consume the same one-use
        // Grant; serializing this aggregate boundary makes the loser observe a
        // typed revision conflict instead of SQLITE_BUSY during read-to-write
        // snapshot upgrade.
        sqlx::query("UPDATE execution_jobs SET revision = revision WHERE id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        let job_row = sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
            .bind(job_id)
            .fetch_optional(&mut *tx)
            .await?;
        let approval_row = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(approval_id)
            .fetch_optional(&mut *tx)
            .await?;
        let (Some(job_row), Some(approval_row)) = (job_row, approval_row) else {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::NotFound);
        };
        let job = execution_job_from_row(&job_row)?;
        crate::memory::cognitive_branch::reject_external(&[&job.context_id, &job.session_id])?;
        let approval = approval_from_row(&approval_row)?;
        validate_persisted_approval_authority(&approval)?;

        let grant_id = approval.grant_id.clone();
        let exact_replay = job.status == ExecutionJobStatus::Running
            && job.claimed_by.as_deref() == Some(worker_id)
            && job.claim_token.as_deref() == Some(claim_token)
            && job.approval_ref == grant_id
            && approval.status == ApprovalStatus::Allowed
            && approval.grant_consumed_at.is_some()
            && approval.consumed_by_claim_token.as_deref() == Some(claim_token);
        if exact_replay {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::Existing { job, approval });
        }

        if job.revision != expected_job_revision || approval.revision != expected_approval_revision
        {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::Conflict {
                job: Some(job),
                approval: Some(approval),
                reason: "Execution Job 或 Approval revision 已变化".to_string(),
            });
        }
        if approval.job_id != job.id {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::Rejected {
                job: Some(job),
                approval: Some(approval),
                reason: "Approval Grant 不属于目标 Execution Job".to_string(),
            });
        }
        if job.status != ExecutionJobStatus::WaitingApproval
            || job.cancel_requested_at.is_some()
            || job.approval_ref.is_some()
        {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::Rejected {
                job: Some(job),
                approval: Some(approval),
                reason: "Execution Job 不处于可消费 Grant 的 waiting_approval 状态".to_string(),
            });
        }
        if approval.status != ApprovalStatus::Allowed
            || approval.grant_consumed_at.is_some()
            || approval.consumed_by_claim_token.is_some()
        {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::Rejected {
                job: Some(job),
                approval: Some(approval),
                reason: "Approval 尚未允许、已取消或 Grant 已被消费".to_string(),
            });
        }
        let Some(grant_id) = grant_id else {
            return Err("Allowed Approval 缺少 Grant ID".into());
        };

        let expected_job_sql = i64::try_from(expected_job_revision)
            .map_err(|_| "Execution Job revision 超出 SQLite INTEGER 范围")?;
        let expected_approval_sql = i64::try_from(expected_approval_revision)
            .map_err(|_| "Approval revision 超出 SQLite INTEGER 范围")?;
        let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let lease_text = lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);

        let consumed = sqlx::query(
            r#"UPDATE approval_requests
               SET revision = revision + 1, grant_consumed_at = ?,
                   consumed_by_claim_token = ?, last_error = NULL, updated_at = ?
               WHERE id = ? AND revision = ? AND job_id = ? AND status = 'allowed'
                 AND grant_id = ? AND grant_consumed_at IS NULL
                 AND consumed_by_claim_token IS NULL"#,
        )
        .bind(&now_text)
        .bind(claim_token)
        .bind(&now_text)
        .bind(approval_id)
        .bind(expected_approval_sql)
        .bind(job_id)
        .bind(&grant_id)
        .execute(&mut *tx)
        .await?;
        if consumed.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(ExecutionApprovalMutation::Conflict {
                job: self.get_execution_job(job_id).await?,
                approval: self.get_approval(approval_id).await?,
                reason: "Approval Grant 消费前置条件不再成立".to_string(),
            });
        }

        let claimed = sqlx::query(
            r#"UPDATE execution_jobs
               SET revision = revision + 1, status = 'running', claimed_by = ?,
                   claim_token = ?, lease_expires_at = ?, heartbeat_at = ?,
                   approval_ref = ?, started_at = COALESCE(started_at, ?), updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'waiting_approval'
                 AND approval_ref IS NULL AND cancel_requested_at IS NULL"#,
        )
        .bind(worker_id)
        .bind(claim_token)
        .bind(lease_text)
        .bind(&now_text)
        .bind(&grant_id)
        .bind(&now_text)
        .bind(&now_text)
        .bind(job_id)
        .bind(expected_job_sql)
        .execute(&mut *tx)
        .await?;
        if claimed.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(ExecutionApprovalMutation::Conflict {
                job: self.get_execution_job(job_id).await?,
                approval: self.get_approval(approval_id).await?,
                reason: "Execution Job claim 前置条件不再成立；Grant 消费已回滚".to_string(),
            });
        }

        let updated_job = sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
            .bind(job_id)
            .fetch_one(&mut *tx)
            .await?;
        let updated_approval = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
            .bind(approval_id)
            .fetch_one(&mut *tx)
            .await?;
        let updated_job = execution_job_from_row(&updated_job)?;
        let updated_approval = approval_from_row(&updated_approval)?;
        tx.commit().await?;
        Ok(ExecutionApprovalMutation::Updated {
            job: updated_job,
            approval: updated_approval,
        })
    }

    async fn park_running_job_for_edge_approval(
        &self,
        job_id: &str,
        expected_claim_token: &str,
        approval: NewApprovalRequest,
        request_event: &Event,
    ) -> Result<ExecutionApprovalMutation, Box<dyn std::error::Error + Send + Sync>> {
        if expected_claim_token.trim().is_empty() {
            return Err("park_running_job_for_edge_approval claim_token 不能为空".into());
        }
        if approval.job_id != job_id {
            return Err("Approval job_id 与 Execution Job id 不一致".into());
        }
        validate_new_approval_request(&approval)?;

        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE execution_jobs SET revision = revision WHERE id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        let Some(job_row) = sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
            .bind(job_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::NotFound);
        };
        let job = execution_job_from_row(&job_row)?;
        crate::approval_authority::validate_approval_request_event(
            request_event,
            (&job).into(),
            &approval,
        )?;
        if job.status == ExecutionJobStatus::WaitingApproval {
            if let Some(existing_row) = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
                .bind(&approval.id)
                .fetch_optional(&mut *tx)
                .await?
            {
                let existing = approval_from_row(&existing_row)?;
                let immutable_match = existing.id == approval.id
                    && existing.job_id == approval.job_id
                    && existing.request_digest == approval.request_digest
                    && existing.policy_digest == approval.policy_digest
                    && existing.action == approval.action
                    && existing.requested == approval.requested
                    && existing.justification == approval.justification
                    && (!existing.status.is_pending()
                        || existing.status == approval.pending_status
                        || (existing.status == ApprovalStatus::PendingHuman
                            && approval.pending_status == ApprovalStatus::PendingAuto));
                if !immutable_match {
                    tx.commit().await?;
                    return Ok(ExecutionApprovalMutation::Conflict {
                        job: Some(job),
                        approval: Some(existing),
                        reason: "Approval identity 或因果摘要已被不同请求占用".to_string(),
                    });
                }
                let event_created =
                    append_event_idempotent_in_transaction(&mut tx, request_event).await?;
                tx.commit().await?;
                if event_created {
                    return Ok(ExecutionApprovalMutation::Created {
                        job,
                        approval: existing,
                    });
                }
                return Ok(ExecutionApprovalMutation::Existing {
                    job,
                    approval: existing,
                });
            }
        }
        if job.status == ExecutionJobStatus::Running
            && job.claim_token.as_deref() != Some(expected_claim_token)
        {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::Conflict {
                job: Some(job),
                approval: None,
                reason: "Execution Job claim token 已失效".to_string(),
            });
        }
        if job.status != ExecutionJobStatus::Running || job.cancel_requested_at.is_some() {
            tx.commit().await?;
            return Ok(ExecutionApprovalMutation::Rejected {
                job: Some(job),
                approval: None,
                reason: "Execution Job 不处于可转为等待审批的 running 状态".to_string(),
            });
        }
        if job.approval_ref.is_some() {
            if let Some(existing_row) = sqlx::query("SELECT * FROM approval_requests WHERE id = ?")
                .bind(&approval.id)
                .fetch_optional(&mut *tx)
                .await?
            {
                let existing = approval_from_row(&existing_row)?;
                if existing.status == ApprovalStatus::Allowed
                    && existing.grant_id == job.approval_ref
                    && existing.grant_consumed_at.is_some()
                    && existing.consumed_by_claim_token.as_deref() == Some(expected_claim_token)
                {
                    tx.commit().await?;
                    return Ok(ExecutionApprovalMutation::Existing {
                        job,
                        approval: existing,
                    });
                }
            }
        }

        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"UPDATE approval_requests
               SET revision = revision + 1,
                   status = 'cancelled',
                   grant_id = NULL,
                   cancel_reason = 'superseded by Edge canonical capability requirement',
                   cancelled_at = ?,
                   updated_at = ?
               WHERE job_id = ? AND status IN ('pending_auto', 'pending_human', 'allowed') AND id <> ?"#,
        )
        .bind(&now)
        .bind(&now)
        .bind(job_id)
        .bind(&approval.id)
        .execute(&mut *tx)
        .await?;

        let parked = sqlx::query(
            r#"UPDATE execution_jobs
               SET revision = revision + 1,
                   status = 'waiting_approval',
                   claimed_by = NULL,
                   claim_token = NULL,
                   lease_expires_at = NULL,
                   approval_ref = NULL,
                   updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'running'
                 AND claim_token = ? AND cancel_requested_at IS NULL"#,
        )
        .bind(&now)
        .bind(job_id)
        .bind(i64::try_from(job.revision)?)
        .bind(expected_claim_token)
        .execute(&mut *tx)
        .await?;
        if parked.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(ExecutionApprovalMutation::Conflict {
                job: self.get_execution_job(job_id).await?,
                approval: None,
                reason: "Execution Job 在转入 waiting_approval 时发生并发修改".to_string(),
            });
        }

        let (approval_record, approval_created) =
            match ensure_approval_in_transaction(&mut tx, &approval).await? {
                ApprovalMutation::Created(record) => (record, true),
                ApprovalMutation::Existing(record) => (record, false),
                ApprovalMutation::Conflict { current, reason } => {
                    tx.rollback().await?;
                    return Ok(ExecutionApprovalMutation::Conflict {
                        job: self.get_execution_job(job_id).await?,
                        approval: Some(current),
                        reason,
                    });
                }
                ApprovalMutation::Rejected { current, reason } => {
                    tx.rollback().await?;
                    return Ok(ExecutionApprovalMutation::Rejected {
                        job: self.get_execution_job(job_id).await?,
                        approval: Some(current),
                        reason,
                    });
                }
                ApprovalMutation::Updated(_) | ApprovalMutation::NotFound => {
                    tx.rollback().await?;
                    return Err("Approval ensure 返回了不可能的状态".into());
                }
            };
        let event_created = append_event_idempotent_in_transaction(&mut tx, request_event).await?;
        let updated_job = execution_job_from_row(
            &sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
                .bind(job_id)
                .fetch_one(&mut *tx)
                .await?,
        )?;
        tx.commit().await?;
        if approval_created || event_created {
            Ok(ExecutionApprovalMutation::Created {
                job: updated_job,
                approval: approval_record,
            })
        } else {
            Ok(ExecutionApprovalMutation::Existing {
                job: updated_job,
                approval: approval_record,
            })
        }
    }

    async fn restore_waiting_job_claim(
        &self,
        job_id: &str,
        expected_job_revision: u64,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>> {
        if worker_id.trim().is_empty() || claim_token.trim().is_empty() {
            return Err("restore_waiting_job_claim worker_id/claim_token 不能为空".into());
        }
        let now = Utc::now();
        if lease_expires_at <= now {
            return Err("restore_waiting_job_claim lease 必须在未来".into());
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE execution_jobs SET revision = revision WHERE id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        let Some(row) = sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
            .bind(job_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(ExecutionJobMutation::NotFound);
        };
        let job = execution_job_from_row(&row)?;
        if job.status == ExecutionJobStatus::Running
            && job.claimed_by.as_deref() == Some(worker_id)
            && job.claim_token.as_deref() == Some(claim_token)
        {
            tx.commit().await?;
            return Ok(ExecutionJobMutation::Existing(job));
        }
        if job.revision != expected_job_revision {
            tx.commit().await?;
            return Ok(ExecutionJobMutation::Conflict { current: job });
        }
        if job.status != ExecutionJobStatus::WaitingApproval {
            tx.commit().await?;
            return Ok(ExecutionJobMutation::Rejected {
                current: job,
                reason: "Execution Job 不处于 waiting_approval 状态，无法恢复 Claim".to_string(),
            });
        }
        let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let lease_text = lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let restored = sqlx::query(
            r#"UPDATE execution_jobs
               SET revision = revision + 1,
                   status = 'running',
                   claimed_by = ?,
                   claim_token = ?,
                   lease_expires_at = ?,
                   heartbeat_at = ?,
                   updated_at = ?
               WHERE id = ? AND revision = ? AND status = 'waiting_approval'"#,
        )
        .bind(worker_id)
        .bind(claim_token)
        .bind(lease_text)
        .bind(&now_text)
        .bind(&now_text)
        .bind(job_id)
        .bind(i64::try_from(expected_job_revision)?)
        .execute(&mut *tx)
        .await?;
        if restored.rows_affected() != 1 {
            let current = execution_job_from_row(
                &sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
                    .bind(job_id)
                    .fetch_one(&mut *tx)
                    .await?,
            )?;
            tx.commit().await?;
            return Ok(ExecutionJobMutation::Conflict { current });
        }
        let updated = execution_job_from_row(
            &sqlx::query("SELECT * FROM execution_jobs WHERE id = ?")
                .bind(job_id)
                .fetch_one(&mut *tx)
                .await?,
        )?;
        tx.commit().await?;
        Ok(ExecutionJobMutation::Updated(updated))
    }
}

pub(super) async fn approval_mutation_failure(
    store: &SqliteStore,
    id: &str,
    expected_revision: u64,
    reason: impl Into<String>,
) -> Result<ApprovalMutation, Box<dyn std::error::Error + Send + Sync>> {
    Ok(match store.get_approval(id).await? {
        Some(current) if current.revision != expected_revision => ApprovalMutation::Conflict {
            current,
            reason: reason.into(),
        },
        Some(current) => ApprovalMutation::Rejected {
            current,
            reason: reason.into(),
        },
        None => ApprovalMutation::NotFound,
    })
}
