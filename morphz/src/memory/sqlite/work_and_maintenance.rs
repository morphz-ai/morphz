use super::*;

pub(super) fn parse_work_assignment_status(
    value: &str,
) -> Result<WorkAssignmentStatus, Box<dyn std::error::Error + Send + Sync>> {
    Ok(match value {
        "queued" => WorkAssignmentStatus::Queued,
        "running" => WorkAssignmentStatus::Running,
        "succeeded" => WorkAssignmentStatus::Succeeded,
        "failed" => WorkAssignmentStatus::Failed,
        "cancelled" => WorkAssignmentStatus::Cancelled,
        "interrupted" => WorkAssignmentStatus::Interrupted,
        other => return Err(format!("unknown Work Assignment status: {other}").into()),
    })
}

pub(super) fn work_assignment_from_sqlite_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<WorkAssignmentRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(WorkAssignmentRecord {
        id: row.get("id"),
        kind: row.get("kind"),
        external_id: row.get("external_id"),
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        role: row.get("role"),
        request_id: row.get("request_id"),
        objective_id: row.get("objective_id"),
        counterparty_id: row.get("counterparty_id"),
        summary: row.get("summary"),
        input: serde_json::from_str(&row.get::<String, _>("input_json"))?,
        output: row
            .get::<Option<String>, _>("output_json")
            .map(|value| serde_json::from_str(&value))
            .transpose()?,
        status: parse_work_assignment_status(&row.get::<String, _>("status"))?,
        status_reason: row.get("status_reason"),
        lease_expires_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("lease_expires_at"))?
            .with_timezone(&Utc),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        created_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("created_at"))?
            .with_timezone(&Utc),
        updated_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("updated_at"))?
            .with_timezone(&Utc),
    })
}

#[async_trait::async_trait]
impl WorkAssignmentStore for SqliteStore {
    async fn create_work_assignment(
        &self,
        assignment: NewWorkAssignment,
    ) -> Result<WorkAssignmentCreateResult, Box<dyn std::error::Error + Send + Sync>> {
        for (field, value) in [
            ("id", assignment.id.as_str()),
            ("kind", assignment.kind.as_str()),
            ("external_id", assignment.external_id.as_str()),
            ("agent_id", assignment.agent_id.as_str()),
            ("context_id", assignment.context_id.as_str()),
            ("session_id", assignment.session_id.as_str()),
            ("role", assignment.role.as_str()),
            ("summary", assignment.summary.as_str()),
        ] {
            if value.trim().is_empty() {
                return Err(format!("Work Assignment {field} must not be empty").into());
            }
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let input_json = serde_json::to_string(&assignment.input)?;
        let created = sqlx::query(
            r#"INSERT OR IGNORE INTO work_assignments
               (id, kind, external_id, agent_id, context_id, session_id, role,
                request_id, objective_id, counterparty_id, summary, input_json,
                output_json, status, status_reason, lease_expires_at, revision, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, 1, ?, ?)"#,
        )
        .bind(&assignment.id)
        .bind(&assignment.kind)
        .bind(&assignment.external_id)
        .bind(&assignment.agent_id)
        .bind(&assignment.context_id)
        .bind(&assignment.session_id)
        .bind(&assignment.role)
        .bind(&assignment.request_id)
        .bind(&assignment.objective_id)
        .bind(&assignment.counterparty_id)
        .bind(&assignment.summary)
        .bind(&input_json)
        .bind(assignment.status.as_str())
        .bind(assignment.lease_expires_at.to_rfc3339_opts(
            chrono::SecondsFormat::Nanos,
            true,
        ))
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1;
        let record = self
            .get_work_assignment(&assignment.id)
            .await?
            .ok_or("Work Assignment insert did not produce a record")?;
        let same_contract = record.kind == assignment.kind
            && record.external_id == assignment.external_id
            && record.agent_id == assignment.agent_id
            && record.context_id == assignment.context_id
            && record.session_id == assignment.session_id
            && record.role == assignment.role
            && record.request_id == assignment.request_id
            && record.objective_id == assignment.objective_id
            && record.counterparty_id == assignment.counterparty_id
            && record.summary == assignment.summary
            && record.input == assignment.input;
        if !same_contract {
            return Err(format!(
                "Work Assignment identity '{}' is occupied by a different contract",
                assignment.id
            )
            .into());
        }
        Ok(WorkAssignmentCreateResult { record, created })
    }

    async fn get_work_assignment(
        &self,
        id: &str,
    ) -> Result<Option<WorkAssignmentRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query("SELECT * FROM work_assignments WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref()
            .map(work_assignment_from_sqlite_row)
            .transpose()
    }

    async fn list_context_work_assignments(
        &self,
        context_id: &str,
        kind: Option<&str>,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<WorkAssignmentRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut builder = QueryBuilder::new("SELECT * FROM work_assignments WHERE context_id = ");
        builder.push_bind(context_id);
        if let Some(kind) = kind {
            builder.push(" AND kind = ");
            builder.push_bind(kind);
        }
        if !include_terminal {
            builder.push(" AND status IN ('queued', 'running')");
        }
        builder.push(" ORDER BY updated_at DESC, id LIMIT ");
        builder.push_bind(i64::try_from(limit.max(1))?);
        let rows = builder.build().fetch_all(&self.pool).await?;
        rows.iter().map(work_assignment_from_sqlite_row).collect()
    }

    async fn list_agent_work_assignments(
        &self,
        agent_id: &str,
        kind: Option<&str>,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<WorkAssignmentRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut builder = QueryBuilder::new("SELECT * FROM work_assignments WHERE agent_id = ");
        builder.push_bind(agent_id);
        if let Some(kind) = kind {
            builder.push(" AND kind = ");
            builder.push_bind(kind);
        }
        if !include_terminal {
            builder.push(" AND status IN ('queued', 'running')");
        }
        builder.push(" ORDER BY updated_at DESC, id LIMIT ");
        builder.push_bind(i64::try_from(limit.max(1))?);
        let rows = builder.build().fetch_all(&self.pool).await?;
        rows.iter().map(work_assignment_from_sqlite_row).collect()
    }

    async fn update_work_assignment(
        &self,
        id: &str,
        mutation: WorkAssignmentMutation,
    ) -> Result<WorkAssignmentMutationResult, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let output_json = mutation
            .output
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let row = sqlx::query(
            r#"UPDATE work_assignments SET
                 status = ?, output_json = COALESCE(?, output_json), status_reason = ?,
                 revision = revision + 1, updated_at = ?
               WHERE id = ? AND revision = ? AND status IN ('queued', 'running')
               RETURNING *"#,
        )
        .bind(mutation.status.as_str())
        .bind(output_json)
        .bind(&mutation.status_reason)
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(mutation.expected_revision)?)
        .fetch_optional(&self.pool)
        .await?;
        if let Some(row) = row {
            return Ok(WorkAssignmentMutationResult::Updated(
                work_assignment_from_sqlite_row(&row)?,
            ));
        }
        Ok(match self.get_work_assignment(id).await? {
            Some(current) => WorkAssignmentMutationResult::Conflict(current),
            None => WorkAssignmentMutationResult::NotFound,
        })
    }
}

pub(super) fn context_capability_binding_from_sqlite_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ContextCapabilityBindingRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ContextCapabilityBindingRecord {
        context_id: row.get("context_id"),
        capability_id: row.get("capability_id"),
        enabled: row.get::<i64, _>("enabled") != 0,
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        updated_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("updated_at"))?
            .with_timezone(&Utc),
    })
}

#[async_trait::async_trait]
impl ContextCapabilityBindingStore for SqliteStore {
    async fn list_context_capability_bindings(
        &self,
        context_id: &str,
    ) -> Result<Vec<ContextCapabilityBindingRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            "SELECT context_id, capability_id, enabled, revision, updated_at \
             FROM context_capability_bindings WHERE context_id = ? ORDER BY capability_id",
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(context_capability_binding_from_sqlite_row)
            .collect()
    }

    async fn get_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
    ) -> Result<Option<ContextCapabilityBindingRecord>, Box<dyn std::error::Error + Send + Sync>>
    {
        let row = sqlx::query(
            "SELECT context_id, capability_id, enabled, revision, updated_at \
             FROM context_capability_bindings WHERE context_id = ? AND capability_id = ?",
        )
        .bind(context_id)
        .bind(capability_id)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref()
            .map(context_capability_binding_from_sqlite_row)
            .transpose()
    }

    async fn update_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
        enabled: bool,
        expected_revision: u64,
    ) -> Result<ContextCapabilityBindingMutation, Box<dyn std::error::Error + Send + Sync>> {
        if capability_id.trim().is_empty() {
            return Err("capability_id must not be empty".into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let changed = if expected_revision == 0 {
            sqlx::query(
                "INSERT INTO context_capability_bindings \
                 (context_id, capability_id, enabled, revision, updated_at) \
                 SELECT ?, ?, ?, 1, ? WHERE EXISTS \
                 (SELECT 1 FROM cognitive_contexts WHERE id = ?) \
                 ON CONFLICT(context_id, capability_id) DO NOTHING \
                 RETURNING context_id, capability_id, enabled, revision, updated_at",
            )
            .bind(context_id)
            .bind(capability_id)
            .bind(if enabled { 1_i64 } else { 0_i64 })
            .bind(&now)
            .bind(context_id)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query(
                "UPDATE context_capability_bindings SET enabled = ?, revision = revision + 1, updated_at = ? \
                 WHERE context_id = ? AND capability_id = ? AND revision = ? \
                 RETURNING context_id, capability_id, enabled, revision, updated_at",
            )
            .bind(if enabled { 1_i64 } else { 0_i64 })
            .bind(&now)
            .bind(context_id)
            .bind(capability_id)
            .bind(i64::try_from(expected_revision)?)
            .fetch_optional(&self.pool)
            .await?
        };
        if let Some(row) = changed.as_ref() {
            return Ok(ContextCapabilityBindingMutation::Updated(
                context_capability_binding_from_sqlite_row(row)?,
            ));
        }
        if let Some(current) = self
            .get_context_capability_binding(context_id, capability_id)
            .await?
        {
            return Ok(ContextCapabilityBindingMutation::Conflict(current));
        }
        let context_exists =
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM cognitive_contexts WHERE id = ?")
                .bind(context_id)
                .fetch_one(&self.pool)
                .await?
                > 0;
        if context_exists {
            return Err(format!(
                "Context capability binding revision conflict: expected {expected_revision}, current 0"
            )
            .into());
        }
        Ok(ContextCapabilityBindingMutation::NotFound)
    }
}

#[async_trait::async_trait]
impl StorageMaintenanceStore for SqliteStore {
    async fn readiness_probe(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let _: i64 = sqlx::query_scalar("SELECT 1").fetch_one(&self.pool).await?;
        Ok(())
    }

    async fn prune_transient_storage(
        &self,
        policy: TransientStorageRetention,
    ) -> Result<StorageMaintenanceReport, Box<dyn std::error::Error + Send + Sync>> {
        if policy.batch_limit == 0 {
            return Ok(StorageMaintenanceReport::default());
        }
        let limit = i64::try_from(policy.batch_limit)?;
        let credentials_cutoff = policy
            .expired_edge_credentials_before
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        let pairing_codes = sqlx::query(
            r#"DELETE FROM execution_node_pairing_codes
               WHERE code_hash IN (
                 SELECT code_hash FROM execution_node_pairing_codes
                 WHERE expires_at <= ?
                 ORDER BY expires_at, code_hash LIMIT ?
               )"#,
        )
        .bind(&credentials_cutoff)
        .bind(limit)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        let challenges = sqlx::query(
            r#"DELETE FROM execution_node_challenges
               WHERE id IN (
                 SELECT id FROM execution_node_challenges
                 WHERE expires_at <= ?
                 ORDER BY expires_at, id LIMIT ?
               )"#,
        )
        .bind(&credentials_cutoff)
        .bind(limit)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(StorageMaintenanceReport {
            expired_pairing_codes_deleted: pairing_codes,
            expired_challenges_deleted: challenges,
        })
    }
}
