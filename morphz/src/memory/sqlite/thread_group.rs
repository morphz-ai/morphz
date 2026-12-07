use super::*;

#[async_trait::async_trait]
impl ThreadGroupStore for SqliteStore {
    async fn get_thread_group(
        &self,
        id: &str,
    ) -> Result<Option<ThreadGroupRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query("SELECT * FROM thread_groups WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(thread_group_from_row).transpose()
    }

    async fn list_thread_groups(
        &self,
        filter: ThreadGroupFilter,
    ) -> Result<Vec<ThreadGroupRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut query = QueryBuilder::new("SELECT * FROM thread_groups WHERE 1=1");
        if let Some(context_id) = filter.context_id {
            query.push(" AND context_id = ").push_bind(context_id);
        }
        if let Some(session_id) = filter.session_id {
            query.push(" AND session_id = ").push_bind(session_id);
        }
        if let Some(supervisor_kind) = filter.supervisor_kind {
            query
                .push(" AND supervisor_kind = ")
                .push_bind(supervisor_kind.as_str());
        }
        if let Some(supervisor_id) = filter.supervisor_id {
            query.push(" AND supervisor_id = ").push_bind(supervisor_id);
        }
        if let Some(generation) = filter.generation {
            query
                .push(" AND generation = ")
                .push_bind(i64::try_from(generation)?);
        }
        if let Some(status) = filter.status {
            query.push(" AND status = ").push_bind(status.as_str());
        } else if !filter.include_terminal {
            query.push(" AND status = 'open'");
        }
        query.push(if filter.newest_first {
            " ORDER BY created_at DESC, id DESC"
        } else {
            " ORDER BY created_at, id"
        });
        if let Some(limit) = filter.limit {
            query.push(" LIMIT ").push_bind(i64::try_from(limit)?);
        }
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(thread_group_from_row).collect()
    }

    async fn count_context_active_thread_groups(
        &self,
        context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        Ok(usize::try_from(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM thread_groups WHERE context_id = ? AND status = 'open'",
            )
            .bind(context_id)
            .fetch_one(&self.pool)
            .await?,
        )?)
    }

    async fn list_thread_groups_by_ids(
        &self,
        context_id: &str,
        group_ids: &[String],
    ) -> Result<Vec<ThreadGroupRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if group_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query =
            QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM thread_groups WHERE context_id = ");
        query.push_bind(context_id).push(" AND id IN (");
        {
            let mut values = query.separated(", ");
            for group_id in group_ids {
                values.push_bind(group_id);
            }
        }
        query.push(") ORDER BY created_at, id");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(thread_group_from_row).collect()
    }

    async fn count_group_members(
        &self,
        ids: &[String],
    ) -> Result<
        Vec<crate::scheduler::domain::GroupMemberCounts>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        if ids.len() > 200 {
            return Err("Group statistics budget exceeded".into());
        }
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("WITH selected(id) AS (VALUES ");
        {
            let mut values = query.separated(",");
            for id in ids {
                values
                    .push("(")
                    .push_bind_unseparated(id)
                    .push_unseparated(")");
            }
        }
        query.push(") SELECT s.id,COUNT(m.thread_id) AS total,COUNT(CASE WHEN m.required=TRUE THEN 1 END) AS required_count,COUNT(CASE WHEN m.required=TRUE AND m.status IN ('completed','failed','cancelled') THEN 1 END) AS terminal_count,COUNT(CASE WHEN m.required=TRUE AND m.status='completed' THEN 1 END) AS successful_count FROM selected s LEFT JOIN thread_group_members m ON m.group_id=s.id GROUP BY s.id");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter()
            .map(|row| {
                Ok(crate::scheduler::domain::GroupMemberCounts {
                    group_id: row.get("id"),
                    total: u64::try_from(row.get::<i64, _>("total"))?,
                    required: u64::try_from(row.get::<i64, _>("required_count"))?,
                    terminal: u64::try_from(row.get::<i64, _>("terminal_count"))?,
                    successful: u64::try_from(row.get::<i64, _>("successful_count"))?,
                })
            })
            .collect()
    }
    async fn read_group_member_page(
        &self,
        id: &str,
        cursor: Option<String>,
        limit: usize,
    ) -> Result<
        crate::memory::directory::CursorPage<ThreadGroupMemberRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        use crate::memory::{directory::CursorPage, group_page::GroupMemberCursor};
        let key = GroupMemberCursor::decode(cursor.as_deref())?;
        let limit = limit.clamp(1, 64);
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT * FROM thread_group_members WHERE group_id=",
        );
        query.push_bind(id);
        if let Some(key) = key {
            query
                .push(" AND (ordinal,thread_id) > (")
                .push_bind(key.ordinal as i64)
                .push(",")
                .push_bind(key.thread_id)
                .push(")");
        }
        query
            .push(" ORDER BY ordinal,thread_id LIMIT ")
            .push_bind((limit + 1) as i64);
        let rows = query.build().fetch_all(&self.pool).await?;
        let has_more = rows.len() > limit;
        let next_cursor = if has_more {
            rows.get(limit - 1).map(|row| {
                GroupMemberCursor {
                    ordinal: row.get::<i64, _>("ordinal") as u64,
                    thread_id: row.get("thread_id"),
                }
                .encode()
            })
        } else {
            None
        };
        let items = rows
            .iter()
            .take(limit)
            .map(thread_group_member_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(CursorPage {
            items,
            has_more,
            next_cursor,
        })
    }

    async fn list_thread_group_members(
        &self,
        group_id: &str,
    ) -> Result<Vec<ThreadGroupMemberRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            "SELECT * FROM thread_group_members WHERE group_id = ? ORDER BY ordinal, thread_id",
        )
        .bind(group_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_group_member_from_row).collect()
    }

    async fn list_thread_group_members_for_groups(
        &self,
        group_ids: &[String],
    ) -> Result<Vec<(String, ThreadGroupMemberRecord)>, Box<dyn std::error::Error + Send + Sync>>
    {
        if group_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT * FROM thread_group_members WHERE group_id IN (",
        );
        {
            let mut values = query.separated(", ");
            for group_id in group_ids {
                values.push_bind(group_id);
            }
        }
        query.push(") ORDER BY group_id, ordinal, thread_id");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter()
            .map(|row| {
                let member = thread_group_member_from_row(row)?;
                Ok((member.group_id.clone(), member))
            })
            .collect()
    }

    async fn get_thread_outcome(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadOutcomeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query("SELECT * FROM thread_outcomes WHERE thread_id = ?")
            .bind(thread_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(thread_outcome_from_row).transpose()
    }

    async fn thread_terminal_sequence(
        &self,
        thread: &ThreadRecord,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
        // Native cancellation invalidates outstanding work by advancing the
        // Thread generation; its terminal receipt belongs to the preceding
        // generation. Match the current row and exact receipt before allowing
        // that one-step cancellation boundary.
        let sequence: Option<Option<i64>> = sqlx::query_scalar("SELECT o.terminal_event_sequence FROM thread_outcomes o JOIN threads t ON t.id=o.thread_id WHERE o.thread_id=? AND t.generation=? AND o.root_turn_id=? AND t.root_turn_id=o.root_turn_id AND o.session_id=? AND t.session_id=o.session_id AND o.terminal_kind=? AND t.status=o.terminal_kind AND t.context_id=? AND t.agent_id=? AND t.result_event_id=? AND o.event_id=t.result_event_id AND (o.thread_generation=t.generation OR (t.status='cancelled' AND o.thread_generation=t.generation-1))")
            .bind(&thread.id).bind(i64::try_from(thread.generation)?).bind(&thread.root_turn_id).bind(&thread.session_id).bind(thread.lifecycle.as_str()).bind(&thread.context_id).bind(&thread.agent_id).bind(&thread.result_event_id).fetch_optional(&self.pool).await?;
        sequence
            .flatten()
            .map(u64::try_from)
            .transpose()
            .map_err(Into::into)
    }

    async fn list_thread_outcomes(
        &self,
        thread_ids: &[String],
    ) -> Result<Vec<ThreadOutcomeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query =
            QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM thread_outcomes WHERE thread_id IN (");
        {
            let mut values = query.separated(", ");
            for thread_id in thread_ids {
                values.push_bind(thread_id);
            }
        }
        query.push(") ORDER BY created_at, thread_id");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(thread_outcome_from_row).collect()
    }

    async fn list_thread_group_outcomes(
        &self,
        group_id: &str,
    ) -> Result<Vec<ThreadOutcomeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT outcome.*
               FROM thread_group_members member
               JOIN thread_outcomes outcome ON outcome.thread_id = member.thread_id
               WHERE member.group_id = ?
               ORDER BY member.ordinal, outcome.created_at"#,
        )
        .bind(group_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_outcome_from_row).collect()
    }

    async fn list_thread_group_outcomes_for_groups(
        &self,
        group_ids: &[String],
    ) -> Result<Vec<(String, ThreadOutcomeRecord)>, Box<dyn std::error::Error + Send + Sync>> {
        if group_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT member.group_id AS outcome_group_id, outcome.* FROM thread_group_members member JOIN thread_outcomes outcome ON outcome.thread_id = member.thread_id WHERE member.group_id IN (",
        );
        {
            let mut values = query.separated(", ");
            for group_id in group_ids {
                values.push_bind(group_id);
            }
        }
        query.push(") ORDER BY member.group_id, member.ordinal, outcome.created_at");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter()
            .map(|row| {
                Ok((
                    row.try_get::<String, _>("outcome_group_id")?,
                    thread_outcome_from_row(row)?,
                ))
            })
            .collect()
    }
}
