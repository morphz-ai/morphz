use super::*;

#[async_trait::async_trait]
impl ActionGroupStore for SqliteStore {
    async fn create_action_group(
        &self,
        group: NewActionGroup,
        members: Vec<NewActionGroupMember>,
    ) -> Result<ActionGroupRecord, Box<dyn std::error::Error + Send + Sync>> {
        if members.len() < 2 {
            return Err("Action Group 至少需要两个成员；单 Action 应直接使用 ExecutionJob".into());
        }
        for (field, value) in [
            ("id", group.id.as_str()),
            ("activation_id", group.activation_id.as_str()),
            ("thread_id", group.thread_id.as_str()),
            ("agent_id", group.agent_id.as_str()),
            ("context_id", group.context_id.as_str()),
            ("session_id", group.session_id.as_str()),
            (
                "assistant_call_event_id",
                group.assistant_call_event_id.as_str(),
            ),
        ] {
            if value.trim().is_empty() {
                return Err(format!("Action Group {field} 不能为空").into());
            }
        }
        let mut seen_calls = std::collections::HashSet::new();
        let mut seen_ordinals = std::collections::HashSet::new();
        for member in &members {
            if member.tool_call_id.trim().is_empty() || member.tool_name.trim().is_empty() {
                return Err("Action Group member tool_call_id/tool_name 不能为空".into());
            }
            if !seen_calls.insert(member.tool_call_id.as_str())
                || !seen_ordinals.insert(member.ordinal)
            {
                return Err("Action Group member 的 tool_call_id/ordinal 必须唯一".into());
            }
        }
        let member_count = i64::try_from(members.len())
            .map_err(|_| "Action Group member 数量超出 SQLite INTEGER 范围")?;
        let objective_revision = group
            .objective_revision
            .map(i64::try_from)
            .transpose()
            .map_err(|_| "Action Group Objective revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE threads SET revision = revision WHERE id = ?")
            .bind(&group.thread_id)
            .execute(&mut *tx)
            .await?;
        let inserted = sqlx::query(
            r#"INSERT OR IGNORE INTO action_groups
               (id, revision, activation_id, thread_id, agent_id, context_id, session_id,
                assistant_call_event_id, objective_id, objective_evaluation_id,
                objective_revision, status, member_count, terminal_member_count,
                created_at, updated_at, settled_at)
               SELECT ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, 0, ?, ?, NULL
               WHERE EXISTS (
                 SELECT 1 FROM threads t JOIN thread_activations a ON a.root_turn_id = t.root_turn_id
                 WHERE t.id = ? AND a.id = ? AND t.status = 'open'
                   AND a.status IN ('queued', 'running') AND a.generation = t.generation
                   AND t.agent_id = ? AND a.agent_id = t.agent_id
                   AND t.context_id = ? AND a.context_id = t.context_id
                   AND t.session_id = ? AND a.session_id = t.session_id
               )"#,
        )
        .bind(&group.id)
        .bind(&group.activation_id)
        .bind(&group.thread_id)
        .bind(&group.agent_id)
        .bind(&group.context_id)
        .bind(&group.session_id)
        .bind(&group.assistant_call_event_id)
        .bind(&group.objective_id)
        .bind(&group.objective_evaluation_id)
        .bind(objective_revision)
        .bind(member_count)
        .bind(&now)
        .bind(&now)
        .bind(&group.thread_id).bind(&group.activation_id).bind(&group.agent_id)
        .bind(&group.context_id).bind(&group.session_id)
        .execute(&mut *tx)
        .await?;
        if inserted.rows_affected() == 1 {
            for member in &members {
                let ordinal = i64::try_from(member.ordinal)
                    .map_err(|_| "Action Group ordinal 超出 SQLite INTEGER 范围")?;
                sqlx::query(
                    r#"INSERT INTO action_group_members
                       (group_id, ordinal, tool_call_id, tool_name, execution_job_id,
                        status, result_event_id, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?)"#,
                )
                .bind(&group.id)
                .bind(ordinal)
                .bind(&member.tool_call_id)
                .bind(&member.tool_name)
                .bind(&member.execution_job_id)
                .bind(&now)
                .bind(&now)
                .execute(&mut *tx)
                .await?;
            }
        }
        let row = sqlx::query("SELECT * FROM action_groups WHERE id = ?")
            .bind(&group.id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or("ActionGroup requires a matching live owner Thread/Activation generation")?;
        let current = action_group_from_row(&row)?;
        let current_members = sqlx::query(
            "SELECT * FROM action_group_members WHERE group_id = ? ORDER BY ordinal, tool_call_id",
        )
        .bind(&group.id)
        .fetch_all(&mut *tx)
        .await?
        .iter()
        .map(action_group_member_from_row)
        .collect::<Result<Vec<_>, _>>()?;
        let exact_group = current.activation_id == group.activation_id
            && current.thread_id == group.thread_id
            && current.agent_id == group.agent_id
            && current.context_id == group.context_id
            && current.session_id == group.session_id
            && current.assistant_call_event_id == group.assistant_call_event_id
            && current.objective_id == group.objective_id
            && current.objective_evaluation_id == group.objective_evaluation_id
            && current.objective_revision == group.objective_revision;
        let exact_members = current_members.len() == members.len()
            && current_members
                .iter()
                .zip(members.iter())
                .all(|(current, requested)| {
                    current.ordinal == requested.ordinal
                        && current.tool_call_id == requested.tool_call_id
                        && current.tool_name == requested.tool_name
                        && current.execution_job_id == requested.execution_job_id
                });
        if !exact_group || !exact_members {
            tx.rollback().await?;
            return Err(format!("Action Group '{}' 的确定性身份被不同内容复用", group.id).into());
        }
        tx.commit().await?;
        Ok(current)
    }

    async fn get_action_group(
        &self,
        id: &str,
    ) -> Result<Option<ActionGroupRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM action_groups WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(action_group_from_row)
            .transpose()
    }

    async fn list_action_groups(
        &self,
        filter: ActionGroupFilter,
    ) -> Result<Vec<ActionGroupRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut query = QueryBuilder::new("SELECT * FROM action_groups WHERE 1=1");
        if let Some(context_id) = filter.context_id {
            query.push(" AND context_id = ").push_bind(context_id);
        }
        if let Some(session_id) = filter.session_id {
            query.push(" AND session_id = ").push_bind(session_id);
        }
        if let Some(activation_id) = filter.activation_id {
            query.push(" AND activation_id = ").push_bind(activation_id);
        }
        if let Some(status) = filter.status {
            query.push(" AND status = ").push_bind(status.as_str());
        } else if !filter.include_terminal {
            query.push(" AND status = 'running'");
        }
        match (filter.after_created_at, filter.after_id) {
            (Some(created_at), Some(id)) => {
                let created_at = created_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
                if filter.newest_first {
                    query
                        .push(" AND (created_at < ")
                        .push_bind(created_at.clone())
                        .push(" OR (created_at = ")
                        .push_bind(created_at)
                        .push(" AND id < ")
                        .push_bind(id)
                        .push("))");
                } else {
                    query
                        .push(" AND (created_at > ")
                        .push_bind(created_at.clone())
                        .push(" OR (created_at = ")
                        .push_bind(created_at)
                        .push(" AND id > ")
                        .push_bind(id)
                        .push("))");
                }
            }
            (None, None) => {}
            _ => return Err("Action Group keyset cursor 必须同时包含 created_at 与 id".into()),
        }
        query.push(if filter.newest_first {
            " ORDER BY created_at DESC, id DESC"
        } else {
            " ORDER BY created_at, id"
        });
        if let Some(limit) = filter.limit {
            query.push(" LIMIT ").push_bind(i64::try_from(limit)?);
        }
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(action_group_from_row)
            .collect()
    }

    async fn list_action_group_members(
        &self,
        group_id: &str,
    ) -> Result<Vec<ActionGroupMemberRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query(
            "SELECT * FROM action_group_members WHERE group_id = ? ORDER BY ordinal, tool_call_id",
        )
        .bind(group_id)
        .fetch_all(&self.pool)
        .await?
        .iter()
        .map(action_group_member_from_row)
        .collect()
    }

    async fn list_action_group_members_for_groups(
        &self,
        group_ids: &[String],
    ) -> Result<Vec<ActionGroupMemberRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if group_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::new("SELECT * FROM action_group_members WHERE group_id IN (");
        let mut separated = query.separated(", ");
        for group_id in group_ids {
            separated.push_bind(group_id);
        }
        separated.push_unseparated(") ORDER BY group_id, ordinal, tool_call_id");
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(action_group_member_from_row)
            .collect()
    }

    async fn commit_action_group_member_result(
        &self,
        group_id: &str,
        tool_call_id: &str,
        status: ActionGroupMemberStatus,
        result_event: &Event,
        settled_event: &Event,
    ) -> Result<ActionGroupMemberCommit, Box<dyn std::error::Error + Send + Sync>> {
        if !status.is_terminal() {
            return Err("Action Group member 只能提交终态结果".into());
        }
        if result_event
            .payload
            .get("action_group_id")
            .and_then(JsonValue::as_str)
            != Some(group_id)
            || result_event
                .payload
                .get("tool_call_id")
                .and_then(JsonValue::as_str)
                != Some(tool_call_id)
        {
            return Err("Action Group member 结果 Event 的 group/tool_call 路由不匹配".into());
        }
        if settled_event
            .payload
            .get("action_group_id")
            .and_then(JsonValue::as_str)
            != Some(group_id)
            || settled_event.topic != "runtime/action_group_settled"
        {
            return Err("Action Group settled Event 的路由或 topic 不匹配".into());
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE action_groups SET revision = revision WHERE id = ?")
            .bind(group_id)
            .execute(&mut *tx)
            .await?;
        let group_row = sqlx::query("SELECT * FROM action_groups WHERE id = ?")
            .bind(group_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| format!("Action Group '{group_id}' 不存在"))?;
        let mut group = action_group_from_row(&group_row)?;
        let member_row = sqlx::query(
            "SELECT * FROM action_group_members WHERE group_id = ? AND tool_call_id = ?",
        )
        .bind(group_id)
        .bind(tool_call_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| format!("Action Group '{group_id}' 不包含调用 '{tool_call_id}'"))?;
        let mut member = action_group_member_from_row(&member_row)?;
        append_event_idempotent_in_transaction(&mut tx, result_event).await?;
        if member.status.is_terminal() {
            if member.status != status
                || member.result_event_id.as_deref() != Some(&result_event.id)
            {
                tx.rollback().await?;
                return Err(format!(
                    "Action Group '{}' member '{}' 已由不同结果终结",
                    group_id, tool_call_id
                )
                .into());
            }
            tx.commit().await?;
            return Ok(ActionGroupMemberCommit {
                group,
                member,
                settled_now: false,
                existing: true,
            });
        }
        if !matches!(
            group.status,
            ActionGroupStatus::Running | ActionGroupStatus::Cancelled
        ) {
            tx.rollback().await?;
            return Err(format!(
                "Action Group '{}' 已是 {}，不能再接收成员结果",
                group_id,
                group.status.as_str()
            )
            .into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"UPDATE action_group_members
               SET status = ?, result_event_id = ?, updated_at = ?
               WHERE group_id = ? AND tool_call_id = ? AND status = 'pending'"#,
        )
        .bind(status.as_str())
        .bind(&result_event.id)
        .bind(&now)
        .bind(group_id)
        .bind(tool_call_id)
        .execute(&mut *tx)
        .await?;
        let terminal_member_count = group.terminal_member_count.saturating_add(1);
        // Cancellation ends the join, not the ability to record an already
        // issued member's late physical result. Never wake/reopen that join.
        let settled_now = group.status == ActionGroupStatus::Running
            && terminal_member_count == group.member_count;
        if settled_now {
            append_event_idempotent_in_transaction(&mut tx, settled_event).await?;
            if settled_event
                .payload
                .get("wake_policy")
                .and_then(JsonValue::as_str)
                == Some("direct_signal")
            {
                let thread_status: Option<String> =
                    sqlx::query_scalar("SELECT status FROM threads WHERE id = ?")
                        .bind(&group.thread_id)
                        .fetch_optional(&mut *tx)
                        .await?;
                match thread_status.as_deref() {
                    Some("open") => {
                        append_direct_thread_signal_in_transaction(
                            &mut tx,
                            settled_event,
                            &group.thread_id,
                        )
                        .await?;
                    }
                    Some(_) => tracing::debug!(
                        action_group_id = %group.id,
                        thread_id = %group.thread_id,
                        event_id = %settled_event.id,
                        event_code = "memory.sqlite.action_group.terminal_thread_wake_suppressed",
                        "Committed a settled Action Group without waking its already-terminal Thread"
                    ),
                    None => {
                        return Err(format!(
                            "Action Group '{}' 的 Thread '{}' 不存在",
                            group.id, group.thread_id
                        )
                        .into())
                    }
                }
            }
            sqlx::query(
                r#"UPDATE action_groups
                   SET revision = revision + 1, status = 'settled',
                       terminal_member_count = ?, updated_at = ?, settled_at = ?
                   WHERE id = ? AND status = 'running'"#,
            )
            .bind(i64::try_from(terminal_member_count)?)
            .bind(&now)
            .bind(&now)
            .bind(group_id)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                r#"UPDATE action_groups
                   SET revision = revision + 1, terminal_member_count = ?, updated_at = ?
                   WHERE id = ? AND status IN ('running', 'cancelled')"#,
            )
            .bind(i64::try_from(terminal_member_count)?)
            .bind(&now)
            .bind(group_id)
            .execute(&mut *tx)
            .await?;
        }
        let group_row = sqlx::query("SELECT * FROM action_groups WHERE id = ?")
            .bind(group_id)
            .fetch_one(&mut *tx)
            .await?;
        group = action_group_from_row(&group_row)?;
        let member_row = sqlx::query(
            "SELECT * FROM action_group_members WHERE group_id = ? AND tool_call_id = ?",
        )
        .bind(group_id)
        .bind(tool_call_id)
        .fetch_one(&mut *tx)
        .await?;
        member = action_group_member_from_row(&member_row)?;
        tx.commit().await?;
        Ok(ActionGroupMemberCommit {
            group,
            member,
            settled_now,
            existing: false,
        })
    }
}
