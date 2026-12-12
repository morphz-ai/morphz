use super::*;

impl SqliteStore {
    pub(super) async fn write_timer<'e>(
        executor: impl sqlx::Executor<'e, Database = sqlx::Sqlite>,
        timer: &NewRuntimeTimer,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        if timer.id.trim().is_empty() || timer.owner_id.trim().is_empty() {
            return Err("Runtime Timer id/owner_id 不能为空".into());
        }
        let generation = i64::try_from(timer.generation)
            .map_err(|_| "Runtime Timer generation 超出 SQLite INTEGER 范围")?;
        let due_at = timer
            .due_at
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let payload_json = serde_json::to_string(&timer.payload)?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let written = sqlx::query(
            r#"INSERT INTO runtime_timers
               (id, generation, kind, owner_id, due_at, status, payload_json,
                created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 generation = excluded.generation,
                 kind = excluded.kind,
                 owner_id = excluded.owner_id,
                 due_at = excluded.due_at,
                 status = 'pending',
                 payload_json = excluded.payload_json,
                 claimed_by = NULL,
                 claim_expires_at = NULL,
                 last_error = NULL,
                 updated_at = excluded.updated_at,
                 fired_at = NULL
               WHERE excluded.generation > runtime_timers.generation
                  OR (excluded.generation = runtime_timers.generation
                      AND runtime_timers.status = 'cancelled')"#,
        )
        .bind(&timer.id)
        .bind(generation)
        .bind(timer.kind.as_str())
        .bind(&timer.owner_id)
        .bind(due_at)
        .bind(payload_json)
        .bind(&now)
        .bind(&now)
        .execute(executor)
        .await?;
        Ok(written.rows_affected() == 1)
    }
}

#[async_trait::async_trait]
impl TimerStore for SqliteStore {
    async fn upsert_runtime_timer(
        &self,
        timer: NewRuntimeTimer,
    ) -> Result<RuntimeTimerRecord, Box<dyn std::error::Error + Send + Sync>> {
        Self::write_timer(&self.pool, &timer).await?;
        self.get_runtime_timer(&timer.id)
            .await?
            .ok_or_else(|| format!("Runtime Timer '{}' upsert 后不存在", timer.id).into())
    }

    async fn get_runtime_timer(
        &self,
        id: &str,
    ) -> Result<Option<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM runtime_timers WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(runtime_timer_from_row)
            .transpose()
    }

    async fn list_runtime_timers(
        &self,
        status: Option<RuntimeTimerStatus>,
    ) -> Result<Vec<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if let Some(status) = status {
            sqlx::query("SELECT * FROM runtime_timers WHERE status = ? ORDER BY due_at, id")
                .bind(status.as_str())
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query("SELECT * FROM runtime_timers ORDER BY due_at, id")
                .fetch_all(&self.pool)
                .await?
        };
        rows.iter().map(runtime_timer_from_row).collect()
    }

    async fn next_runtime_timer_due_at(
        &self,
    ) -> Result<Option<DateTime<Utc>>, Box<dyn std::error::Error + Send + Sync>> {
        let due_at = sqlx::query_scalar::<_, Option<String>>(
            r#"SELECT MIN(
                   CASE WHEN status = 'pending' THEN due_at ELSE claim_expires_at END
               )
               FROM runtime_timers
               WHERE status = 'pending'
                  OR (status = 'claimed' AND claim_expires_at IS NOT NULL)"#,
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(due_at.as_deref().map(parse_time))
    }

    async fn claim_due_runtime_timers(
        &self,
        now: DateTime<Utc>,
        claim_token: &str,
        claim_expires_at: DateTime<Utc>,
        limit: usize,
    ) -> Result<Vec<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if claim_token.trim().is_empty() {
            return Err("Runtime Timer claim token 不能为空".into());
        }
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(limit)
            .map_err(|_| "Runtime Timer claim limit 超出 SQLite INTEGER 范围")?;
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let claim_expires_at = claim_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // The Timer Engine wakes periodically even when no timer is due. Do a
        // read-only indexed preflight so an idle Runtime never acquires
        // SQLite's single writer merely to discover an empty queue.
        let due = sqlx::query_scalar::<_, i64>(
            r#"SELECT EXISTS(
                 SELECT 1 FROM runtime_timers
                 WHERE (status = 'pending' AND due_at <= ?)
                    OR (status = 'claimed' AND claim_expires_at <= ?)
               )"#,
        )
        .bind(&now)
        .bind(&now)
        .fetch_one(&self.pool)
        .await?
            != 0;
        if !due {
            return Ok(Vec::new());
        }
        // Return precisely this bounded claim. Looking up every row for the
        // token can re-deliver outstanding leases and exceed the batch limit.
        let rows = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'claimed', claimed_by = ?, claim_expires_at = ?, updated_at = ?
               WHERE id IN (
                 SELECT id FROM runtime_timers
                 WHERE (status = 'pending' AND due_at <= ?)
                    OR (status = 'claimed' AND claim_expires_at <= ?)
                 ORDER BY CASE WHEN status = 'pending' THEN due_at ELSE claim_expires_at END, id
                 LIMIT ?
               )
               AND ((status = 'pending' AND due_at <= ?)
                 OR (status = 'claimed' AND claim_expires_at <= ?))
               RETURNING *"#,
        )
        .bind(claim_token)
        .bind(&claim_expires_at)
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .bind(limit)
        .bind(&now)
        .bind(&now)
        .fetch_all(&self.pool)
        .await?;
        let mut timers = rows
            .iter()
            .map(runtime_timer_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        // RETURNING does not guarantee the input order, just as on PostgreSQL.
        timers.sort_by(|a, b| a.due_at.cmp(&b.due_at).then_with(|| a.id.cmp(&b.id)));
        Ok(timers)
    }

    async fn complete_runtime_timer(
        &self,
        id: &str,
        generation: u64,
        claim_token: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let generation = i64::try_from(generation)
            .map_err(|_| "Runtime Timer generation 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'fired', claimed_by = NULL, claim_expires_at = NULL,
                   last_error = NULL, updated_at = ?, fired_at = ?
               WHERE id = ? AND generation = ? AND status = 'claimed' AND claimed_by = ?"#,
        )
        .bind(&now)
        .bind(&now)
        .bind(id)
        .bind(generation)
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
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let generation = i64::try_from(generation)
            .map_err(|_| "Runtime Timer generation 超出 SQLite INTEGER 范围")?;
        let due_at = due_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let error = error.map(|value| value.chars().take(10_000).collect::<String>());
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'pending', due_at = ?, claimed_by = NULL,
                   claim_expires_at = NULL, last_error = ?, updated_at = ?
               WHERE id = ? AND generation = ? AND status = 'claimed' AND claimed_by = ?"#,
        )
        .bind(due_at)
        .bind(error)
        .bind(now)
        .bind(id)
        .bind(generation)
        .bind(claim_token)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    async fn cancel_runtime_timer(
        &self,
        id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'cancelled', claimed_by = NULL, claim_expires_at = NULL,
                   updated_at = ?
               WHERE id = ? AND status = 'pending'"#,
        )
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}
