use super::*;

pub(super) fn validate_execution_target_registration(
    registration: &ExecutionTargetRegistration,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if registration.id.trim().is_empty() || registration.name.trim().is_empty() {
        return Err("Execution Target id/name 不能为空".into());
    }
    if !registration.metadata.is_object() {
        return Err("Execution Target metadata 必须是 JSON object".into());
    }
    fn contains_secret(value: &JsonValue) -> bool {
        match value {
            JsonValue::Object(object) => object.iter().any(|(key, value)| {
                matches!(
                    key.to_ascii_lowercase().as_str(),
                    "token"
                        | "api_key"
                        | "apikey"
                        | "password"
                        | "private_key"
                        | "secret"
                        | "credential"
                ) || contains_secret(value)
            }),
            JsonValue::Array(values) => values.iter().any(contains_secret),
            _ => false,
        }
    }
    if contains_secret(&registration.metadata) {
        return Err("Execution Target metadata 禁止包含凭证值".into());
    }
    if registration
        .capabilities
        .iter()
        .any(|capability| capability.trim().is_empty())
    {
        return Err("Execution Target capability 不能为空".into());
    }
    Ok(())
}

impl SqliteStore {
    pub(crate) async fn register_target_descriptor(
        &self,
        mut registration: ExecutionTargetRegistration,
        bootstrap_owner: Option<&str>,
    ) -> Result<ExecutionTargetRecord, Box<dyn std::error::Error + Send + Sync>> {
        validate_execution_target_registration(&registration)?;
        registration.retain_display_name(None);
        registration.capabilities.sort();
        registration.capabilities.dedup();
        let capabilities_json = serde_json::to_string(&registration.capabilities)?;
        let metadata_json = serde_json::to_string(&registration.metadata)?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let last_seen_at = registration
            .last_seen_at
            .map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));

        let mut tx = self.pool.begin().await?;
        let inserted = sqlx::query(
            r#"INSERT OR IGNORE INTO execution_targets
               (id, revision, owner_principal_id, provider_node_id, kind, name, status,
                platform, workspace_root, capabilities_json, metadata_json, policy_digest,
                created_at, updated_at, last_seen_at)
               VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
        )
        .bind(&registration.id)
        .bind(&registration.owner_principal_id)
        .bind(&registration.provider_node_id)
        .bind(registration.kind.as_str())
        .bind(&registration.name)
        .bind(registration.status.as_str())
        .bind(&registration.platform)
        .bind(&registration.workspace_root)
        .bind(&capabilities_json)
        .bind(&metadata_json)
        .bind(&registration.policy_digest)
        .bind(&now)
        .bind(&now)
        .bind(&last_seen_at)
        .execute(&mut *tx)
        .await?;

        let row = sqlx::query("SELECT * FROM execution_targets WHERE id = ?")
            .bind(&registration.id)
            .fetch_one(&mut *tx)
            .await?;
        let current = execution_target_from_row(&row)?;
        if inserted.rows_affected() == 0 {
            let bind_owner = registration.binds_initial_local_owner(&current, bootstrap_owner);
            if current.kind != registration.kind
                || (current.owner_principal_id != registration.owner_principal_id && !bind_owner)
            {
                return Err(format!(
                    "Execution Target '{}' 已被不同 kind/owner 占用",
                    registration.id
                )
                .into());
            }
            // A durable administrative disable cannot be undone by a stale
            // provider heartbeat. Re-enable requires the CAS control method.
            if current.status == ExecutionTargetStatus::Disabled
                && registration.status != ExecutionTargetStatus::Disabled
            {
                tx.commit().await?;
                return Ok(current);
            }
            // A heartbeat republishes the pairing descriptor. The owning
            // Session can change the displayed name independently of it.
            if crate::browser_edge::is_browser_edge(&registration.id) {
                registration.name.clone_from(&current.name);
            }
            registration.retain_display_name(Some(&current));
            let descriptor_changed = bind_owner
                || current.provider_node_id != registration.provider_node_id
                || current.name != registration.name
                || current.status != registration.status
                || current.platform != registration.platform
                || current.workspace_root != registration.workspace_root
                || current.capabilities != registration.capabilities
                || current.metadata != registration.metadata
                || current.policy_digest != registration.policy_digest;
            if descriptor_changed {
                sqlx::query(
                    r#"UPDATE execution_targets
                       SET revision = revision + 1, provider_node_id = ?, name = ?, status = ?,
                           platform = ?, workspace_root = ?, capabilities_json = ?,
                           metadata_json = ?, policy_digest = ?, updated_at = ?, last_seen_at = ?,
                           owner_principal_id = ?
                       WHERE id = ? AND revision = ?"#,
                )
                .bind(&registration.provider_node_id)
                .bind(&registration.name)
                .bind(registration.status.as_str())
                .bind(&registration.platform)
                .bind(&registration.workspace_root)
                .bind(&capabilities_json)
                .bind(serde_json::to_string(&registration.metadata)?)
                .bind(&registration.policy_digest)
                .bind(&now)
                .bind(&last_seen_at)
                .bind(&registration.owner_principal_id)
                .bind(&registration.id)
                .bind(i64::try_from(current.revision)?)
                .execute(&mut *tx)
                .await?;
            } else if last_seen_at.is_some() {
                sqlx::query("UPDATE execution_targets SET last_seen_at = ? WHERE id = ?")
                    .bind(&last_seen_at)
                    .bind(&registration.id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        let row = sqlx::query("SELECT * FROM execution_targets WHERE id = ?")
            .bind(&registration.id)
            .fetch_one(&mut *tx)
            .await?;
        let target = execution_target_from_row(&row)?;
        tx.commit().await?;
        Ok(target)
    }
}

#[async_trait::async_trait]
impl ExecutionTargetStore for SqliteStore {
    async fn register_execution_target(
        &self,
        registration: ExecutionTargetRegistration,
    ) -> Result<ExecutionTargetRecord, Box<dyn std::error::Error + Send + Sync>> {
        self.register_target_descriptor(registration, None).await
    }

    async fn set_browser_target_name(
        &self,
        id: &str,
        principal_id: &str,
        session_id: &str,
        name: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query(
            r#"UPDATE execution_targets SET name = ?
               WHERE id = ? AND owner_principal_id = ? AND provider_node_id = id
                 AND json_extract(metadata_json, '$.session_id') = ? AND name <> ?"#,
        )
        .bind(name)
        .bind(id)
        .bind(principal_id)
        .bind(session_id)
        .bind(name)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn set_target_display_name(
        &self,
        id: &str,
        owner: Option<&str>,
        browser_session: Option<&str>,
        expected: Option<&str>,
        name: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let updated = sqlx::query(
            r#"UPDATE execution_targets SET metadata_json = json_set(metadata_json, '$.user_display_name', ?1)
               WHERE id = ?2 AND owner_principal_id IS ?3
                 AND (?4 IS NULL OR (provider_node_id = id AND json_extract(metadata_json, '$.session_id') = ?4))
                 AND json_extract(metadata_json, '$.user_display_name') IS ?5"#,
        )
        .bind(name)
        .bind(id)
        .bind(owner)
        .bind(browser_session)
        .bind(expected)
        .execute(&self.pool)
        .await?;
        Ok(updated.rows_affected() == 1)
    }

    async fn get_execution_target(
        &self,
        id: &str,
    ) -> Result<Option<ExecutionTargetRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM execution_targets WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(execution_target_from_row)
            .transpose()
    }

    async fn read_target_discovery_page(
        &self,
        request: crate::memory::TargetDiscoveryQuery,
    ) -> Result<crate::memory::TargetDiscoveryPage, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::target_discovery::discover!(
            sqlx::Sqlite,
            &self.pool,
            request,
            execution_target_from_row,
            "json_extract(t.metadata_json, '$.session_id')"
        )
    }

    async fn list_execution_targets(
        &self,
        filter: ExecutionTargetFilter,
    ) -> Result<Vec<ExecutionTargetRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if filter.limit == Some(0) {
            return Ok(Vec::new());
        }
        let mut query =
            QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM execution_targets WHERE 1=1");
        if let Some(owner) = filter.owner_principal_id {
            query.push(" AND owner_principal_id = ").push_bind(owner);
        } else if filter.owner_principal_is_null {
            query.push(" AND owner_principal_id IS NULL");
        }
        if let Some(principal_id) = filter.visible_to_principal_id {
            query
                .push(" AND (owner_principal_id IS NULL OR owner_principal_id = ")
                .push_bind(principal_id)
                .push(")");
        }
        if let Some(provider) = filter.provider_node_id {
            query.push(" AND provider_node_id = ").push_bind(provider);
        } else if filter.provider_node_is_null {
            query.push(" AND provider_node_id IS NULL");
        }
        if let Some(kind) = filter.kind {
            query.push(" AND kind = ").push_bind(kind.as_str());
        }
        if let Some(status) = filter.status {
            query.push(" AND status = ").push_bind(status.as_str());
        }
        if let Some(session_id) = filter.browser_session_id {
            let cutoff = crate::browser_edge::freshness_cutoff()
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            query
                .push(" AND id LIKE 'browser-edge-%' AND status = 'online' AND provider_node_id = id AND kind = 'edge_node'")
                .push(" AND json_extract(metadata_json, '$.session_id') = ").push_bind(session_id)
                .push(" AND last_seen_at >= ").push_bind(cutoff)
                .push(" ORDER BY last_seen_at DESC, id");
        } else {
            if filter.exclude_browser_edge {
                query.push(" AND id NOT LIKE 'browser-edge-%'");
            }
            query.push(" ORDER BY updated_at DESC, id");
        }
        if let Some(limit) = filter.limit {
            query
                .push(" LIMIT ")
                .push_bind(i64::try_from(limit).map_err(|_| "Target 查询上限过大")?);
        }
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(execution_target_from_row).collect()
    }

    async fn set_execution_target_status(
        &self,
        id: &str,
        expected_revision: u64,
        status: ExecutionTargetStatus,
    ) -> Result<ExecutionTargetMutation, Box<dyn std::error::Error + Send + Sync>> {
        let Some(current) = self.get_execution_target(id).await? else {
            return Ok(ExecutionTargetMutation::NotFound);
        };
        if current.revision != expected_revision {
            return Ok(ExecutionTargetMutation::Conflict { current });
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            "UPDATE execution_targets SET revision = revision + 1, status = ?, updated_at = ? WHERE id = ? AND revision = ?",
        )
        .bind(status.as_str())
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        let current = self
            .get_execution_target(id)
            .await?
            .ok_or("Execution Target 在状态更新后消失")?;
        if updated.rows_affected() == 1 {
            Ok(ExecutionTargetMutation::Updated(current))
        } else {
            Ok(ExecutionTargetMutation::Conflict { current })
        }
    }
}

#[async_trait::async_trait]
impl ExecutionTargetAuthorizationStore for SqliteStore {
    async fn authorize_execution_target(
        &self,
        authorization: NewExecutionTargetAuthorization,
    ) -> Result<ExecutionTargetAuthorizationMutation, Box<dyn std::error::Error + Send + Sync>>
    {
        if authorization.id.trim().is_empty()
            || authorization.target_id.trim().is_empty()
            || authorization.owner_principal_id.trim().is_empty()
            || authorization.scope_id.trim().is_empty()
        {
            return Err("Execution Target authorization 字段不能为空".into());
        }
        // Reserve the WAL writer before reading the owner and scoped grant.
        // SQLite cannot wait out a deferred read-to-write upgrade once a
        // peer holds the writer slot or has invalidated the read snapshot.
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        let target = sqlx::query("SELECT owner_principal_id FROM execution_targets WHERE id = ?")
            .bind(&authorization.target_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or("Execution Target 不存在")?;
        if target
            .get::<Option<String>, _>("owner_principal_id")
            .as_deref()
            != Some(authorization.owner_principal_id.as_str())
        {
            return Err("只有 Target 所有者可以创建 scoped authorization".into());
        }
        let existing = sqlx::query(
            r#"SELECT * FROM execution_target_authorizations
               WHERE target_id = ? AND owner_principal_id = ? AND scope = ? AND scope_id = ?"#,
        )
        .bind(&authorization.target_id)
        .bind(&authorization.owner_principal_id)
        .bind(authorization.scope.as_str())
        .bind(&authorization.scope_id)
        .fetch_optional(&mut *tx)
        .await?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        if let Some(row) = existing {
            let current = execution_target_authorization_from_row(&row)?;
            if current.status == ExecutionTargetAuthorizationStatus::Active {
                tx.commit().await?;
                return Ok(ExecutionTargetAuthorizationMutation::Existing(current));
            }
            let updated = sqlx::query(
                r#"UPDATE execution_target_authorizations
                   SET revision = revision + 1, status = 'active', updated_at = ?,
                       revoked_at = NULL, revoke_reason = NULL
                   WHERE id = ? AND revision = ?"#,
            )
            .bind(&now)
            .bind(&current.id)
            .bind(i64::try_from(current.revision)?)
            .execute(&mut *tx)
            .await?;
            let row = sqlx::query("SELECT * FROM execution_target_authorizations WHERE id = ?")
                .bind(&current.id)
                .fetch_one(&mut *tx)
                .await?;
            let latest = execution_target_authorization_from_row(&row)?;
            tx.commit().await?;
            return Ok(if updated.rows_affected() == 1 {
                ExecutionTargetAuthorizationMutation::Updated(latest)
            } else {
                ExecutionTargetAuthorizationMutation::Conflict { current: latest }
            });
        }
        sqlx::query(
            r#"INSERT INTO execution_target_authorizations
               (id, revision, target_id, owner_principal_id, scope, scope_id, status,
                created_at, updated_at)
               VALUES (?, 1, ?, ?, ?, ?, 'active', ?, ?)"#,
        )
        .bind(&authorization.id)
        .bind(&authorization.target_id)
        .bind(&authorization.owner_principal_id)
        .bind(authorization.scope.as_str())
        .bind(&authorization.scope_id)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query("SELECT * FROM execution_target_authorizations WHERE id = ?")
            .bind(&authorization.id)
            .fetch_one(&mut *tx)
            .await?;
        let created = execution_target_authorization_from_row(&row)?;
        tx.commit().await?;
        Ok(ExecutionTargetAuthorizationMutation::Created(created))
    }

    async fn get_execution_target_authorization(
        &self,
        id: &str,
    ) -> Result<Option<ExecutionTargetAuthorizationRecord>, Box<dyn std::error::Error + Send + Sync>>
    {
        sqlx::query("SELECT * FROM execution_target_authorizations WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(execution_target_authorization_from_row)
            .transpose()
    }

    async fn list_execution_target_authorizations(
        &self,
        filter: ExecutionTargetAuthorizationFilter,
    ) -> Result<Vec<ExecutionTargetAuthorizationRecord>, Box<dyn std::error::Error + Send + Sync>>
    {
        if filter.limit == Some(0) {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT * FROM execution_target_authorizations WHERE 1=1",
        );
        if let Some(target_id) = filter.target_id {
            query.push(" AND target_id = ").push_bind(target_id);
        }
        if let Some(owner) = filter.owner_principal_id {
            query.push(" AND owner_principal_id = ").push_bind(owner);
        }
        if let Some(scope) = filter.scope {
            query.push(" AND scope = ").push_bind(scope.as_str());
        }
        if let Some(scope_id) = filter.scope_id {
            query.push(" AND scope_id = ").push_bind(scope_id);
        }
        if filter.active_only {
            query.push(" AND status = 'active'");
        }
        query.push(" ORDER BY updated_at DESC, id");
        if let Some(limit) = filter.limit {
            query.push(" LIMIT ").push_bind(i64::try_from(limit)?);
        }
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter()
            .map(execution_target_authorization_from_row)
            .collect()
    }

    async fn revoke_execution_target_authorization(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ExecutionTargetAuthorizationMutation, Box<dyn std::error::Error + Send + Sync>>
    {
        let Some(current) = self.get_execution_target_authorization(id).await? else {
            return Ok(ExecutionTargetAuthorizationMutation::NotFound);
        };
        if current.status == ExecutionTargetAuthorizationStatus::Revoked {
            return Ok(ExecutionTargetAuthorizationMutation::Existing(current));
        }
        if current.revision != expected_revision {
            return Ok(ExecutionTargetAuthorizationMutation::Conflict { current });
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE execution_target_authorizations
               SET revision = revision + 1, status = 'revoked', updated_at = ?,
                   revoked_at = ?, revoke_reason = ?
               WHERE id = ? AND revision = ? AND status = 'active'"#,
        )
        .bind(&now)
        .bind(&now)
        .bind(reason)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        let current = self
            .get_execution_target_authorization(id)
            .await?
            .ok_or("Execution Target authorization 在撤销后消失")?;
        Ok(if updated.rows_affected() == 1 {
            ExecutionTargetAuthorizationMutation::Updated(current)
        } else {
            ExecutionTargetAuthorizationMutation::Conflict { current }
        })
    }

    async fn has_active_execution_target_authorization(
        &self,
        target_id: &str,
        owner_principal_id: &str,
        agent_id: &str,
        context_id: &str,
        thread_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        Ok(sqlx::query_scalar::<_, i64>(
            r#"SELECT EXISTS(
                   SELECT 1 FROM execution_target_authorizations
                   WHERE target_id = ? AND owner_principal_id = ? AND status = 'active'
                     AND ((scope = 'agent' AND scope_id = ?)
                       OR (scope = 'context' AND scope_id = ?)
                       OR (scope = 'thread' AND scope_id = ?))
               )"#,
        )
        .bind(target_id)
        .bind(owner_principal_id)
        .bind(agent_id)
        .bind(context_id)
        .bind(thread_id)
        .fetch_one(&self.pool)
        .await?
            != 0)
    }

    async fn has_execution_target_authorization_history(
        &self,
        target_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        Ok(sqlx::query_scalar::<_, i64>(
            "SELECT EXISTS(SELECT 1 FROM execution_target_authorizations WHERE target_id = ?)",
        )
        .bind(target_id)
        .fetch_one(&self.pool)
        .await?
            > 0)
    }
}
