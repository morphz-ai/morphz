use super::*;

pub(super) fn provider_account_state_from_sqlite_row(
    row: &SqliteRow,
) -> Result<ProviderAccountStateRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ProviderAccountStateRecord {
        account_id: row.get("account_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        status: ProviderAccountStatus::parse(&row.get::<String, _>("status"))?,
        cooldown_until: row
            .get::<Option<String>, _>("cooldown_until")
            .map(|value| parse_time(&value)),
        last_error_kind: row.get("last_error_kind"),
        last_used_at: row
            .get::<Option<String>, _>("last_used_at")
            .map(|value| parse_time(&value)),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn provider_route_account_state_from_sqlite_row(
    row: &SqliteRow,
) -> Result<ProviderRouteAccountStateRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ProviderRouteAccountStateRecord {
        route_id: row.get("route_id"),
        account_id: row.get("account_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        status: ProviderAccountStatus::parse(&row.get::<String, _>("status"))?,
        cooldown_until: row
            .get::<Option<String>, _>("cooldown_until")
            .map(|value| parse_time(&value)),
        last_error_kind: row.get("last_error_kind"),
        last_used_at: row
            .get::<Option<String>, _>("last_used_at")
            .map(|value| parse_time(&value)),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn provider_account_affinity_from_sqlite_row(
    row: &SqliteRow,
) -> Result<ProviderAccountAffinityRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ProviderAccountAffinityRecord {
        route_id: row.get("route_id"),
        scope_key: row.get("scope_key"),
        account_id: row.get("account_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn provider_refresh_lease_from_sqlite_row(
    row: &SqliteRow,
) -> Result<ProviderRefreshLeaseRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(ProviderRefreshLeaseRecord {
        account_id: row.get("account_id"),
        generation: u64::try_from(row.get::<i64, _>("generation"))?,
        owner_id: row.get("owner_id"),
        lease_expires_at: parse_time(&row.get::<String, _>("lease_expires_at")),
        updated_at: parse_time(&row.get::<String, _>("updated_at")),
    })
}

pub(super) fn provider_model_catalog_from_sqlite_row(
    row: &SqliteRow,
) -> ProviderModelCatalogRecord {
    ProviderModelCatalogRecord {
        provider_instance_id: row.get("provider_instance_id"),
        auth_account_id: row.get("auth_account_id"),
        physical_model: row.get("physical_model"),
        adapter_id: row.get("adapter_id"),
        adapter_version: row.get("adapter_version"),
        protocol: row.get("protocol"),
        source: row.get("source"),
        observed_at: parse_time(&row.get::<String, _>("observed_at")),
    }
}

#[async_trait::async_trait]
impl ProviderModelCatalogStore for SqliteStore {
    async fn replace_observed_model_catalog(
        &self,
        provider_instance_id: &str,
        auth_account_id: &str,
        adapter_id: &str,
        adapter_version: &str,
        protocol: &str,
        source: &str,
        physical_models: &[String],
        observed_at: DateTime<Utc>,
        endpoint: &str,
        profiles: &std::collections::BTreeMap<String, crate::config::ProviderModelConfig>,
    ) -> Result<Vec<ProviderModelCatalogRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if provider_instance_id.trim().is_empty() || auth_account_id.trim().is_empty() {
            return Err("Provider Instance 与 Auth Account ID 不能为空".into());
        }
        if !crate::memory::catalog_within_budget(physical_models) {
            return Err("Provider model catalog exceeds the model count or ID size budget".into());
        }
        let endpoint_hash = crate::provider::media_endpoint_hash(endpoint);
        let mut models = physical_models
            .iter()
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty())
            .collect::<Vec<_>>();
        models.sort();
        models.dedup();
        let timestamp = observed_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "DELETE FROM provider_model_catalog WHERE provider_instance_id = ? AND auth_account_id = ?",
        )
        .bind(provider_instance_id)
        .bind(auth_account_id)
        .execute(&mut *tx)
        .await?;
        for model in &models {
            sqlx::query(
                r#"INSERT INTO provider_model_catalog
                   (provider_instance_id, auth_account_id, physical_model, adapter_id,
                    adapter_version, protocol, source, observed_at, input_modalities_json, media_endpoint_hash)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
            )
            .bind(provider_instance_id)
            .bind(auth_account_id)
            .bind(model)
            .bind(adapter_id)
            .bind(adapter_version)
            .bind(protocol)
            .bind(source)
            .bind(&timestamp)
            .bind(profiles.get(model).and_then(|p| p.input_modalities.as_ref()).map(serde_json::to_string).transpose()?)
            .bind(&endpoint_hash)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(models
            .into_iter()
            .map(|physical_model| ProviderModelCatalogRecord {
                provider_instance_id: provider_instance_id.into(),
                auth_account_id: auth_account_id.into(),
                physical_model,
                adapter_id: adapter_id.into(),
                adapter_version: adapter_version.into(),
                protocol: protocol.into(),
                source: source.into(),
                observed_at,
            })
            .collect())
    }

    async fn list_provider_model_catalog(
        &self,
    ) -> Result<Vec<ProviderModelCatalogRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT provider_instance_id, auth_account_id, physical_model, adapter_id,
                      adapter_version, protocol, source, observed_at FROM provider_model_catalog
               ORDER BY provider_instance_id, auth_account_id, physical_model"#,
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .iter()
            .map(provider_model_catalog_from_sqlite_row)
            .collect())
    }
}

#[async_trait::async_trait]
impl ProviderAccountStateStore for SqliteStore {
    async fn observed_input_modalities(
        &self,
        binding: &crate::llm::ModelAttemptBinding,
    ) -> Result<Option<Vec<crate::config::InputModality>>, Box<dyn std::error::Error + Send + Sync>>
    {
        let value = sqlx::query_scalar::<_, String>(crate::memory::OBSERVED_MEDIA_SQL)
            .bind(&binding.provider_instance_id)
            .bind(&binding.auth_account_id)
            .bind(&binding.physical_model)
            .bind(&binding.protocol)
            .bind(&binding.provider_adapter)
            .bind(&binding.provider_adapter_version)
            .bind(crate::provider::media_endpoint_hash(&binding.endpoint))
            .fetch_optional(&self.pool)
            .await?;
        Ok(value.as_deref().map(serde_json::from_str).transpose()?)
    }

    async fn get_provider_account_state(
        &self,
        account_id: &str,
    ) -> Result<Option<ProviderAccountStateRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query("SELECT * FROM provider_account_states WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref()
            .map(provider_account_state_from_sqlite_row)
            .transpose()
    }

    async fn put_provider_account_state(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        status: ProviderAccountStatus,
        cooldown_until: Option<DateTime<Utc>>,
        last_error_kind: Option<&str>,
        mark_used: bool,
    ) -> Result<ProviderAccountStateRecord, Box<dyn std::error::Error + Send + Sync>> {
        if account_id.trim().is_empty() {
            return Err("Provider Account ID 不能为空".into());
        }
        let now = Utc::now();
        let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let cooldown =
            cooldown_until.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let mut tx = self.pool.begin().await?;
        let current =
            sqlx::query("SELECT revision FROM provider_account_states WHERE account_id = ?")
                .bind(account_id)
                .fetch_optional(&mut *tx)
                .await?;
        let current_revision = current
            .as_ref()
            .map(|row| u64::try_from(row.get::<i64, _>("revision")))
            .transpose()?;
        if expected_revision.is_some() && expected_revision != current_revision {
            return Err(format!(
                "Provider Account '{account_id}' revision 冲突：期望 {:?}，当前 {:?}",
                expected_revision, current_revision
            )
            .into());
        }
        let next_revision = current_revision.unwrap_or_default().saturating_add(1);
        let next_revision_i64 = i64::try_from(next_revision)?;
        sqlx::query(
            r#"INSERT INTO provider_account_states
               (account_id, revision, status, cooldown_until, last_error_kind, last_used_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(account_id) DO UPDATE SET
                 revision = excluded.revision,
                 status = excluded.status,
                 cooldown_until = excluded.cooldown_until,
                 last_error_kind = excluded.last_error_kind,
                 last_used_at = CASE WHEN ? THEN excluded.last_used_at ELSE provider_account_states.last_used_at END,
                 updated_at = excluded.updated_at"#,
        )
        .bind(account_id)
        .bind(next_revision_i64)
        .bind(status.as_str())
        .bind(cooldown)
        .bind(last_error_kind)
        .bind(&now_text)
        .bind(&now_text)
        .bind(mark_used)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query("SELECT * FROM provider_account_states WHERE account_id = ?")
            .bind(account_id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        provider_account_state_from_sqlite_row(&row)
    }

    async fn compare_and_set_provider_account_state(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        status: ProviderAccountStatus,
        cooldown_until: Option<DateTime<Utc>>,
        last_error_kind: Option<&str>,
        mark_used: bool,
    ) -> Result<ProviderAccountStateRecord, Box<dyn std::error::Error + Send + Sync>> {
        if account_id.trim().is_empty() {
            return Err("Provider Account ID 不能为空".into());
        }
        let now = Utc::now();
        let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let cooldown =
            cooldown_until.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let row = if let Some(expected_revision) = expected_revision {
            sqlx::query(
                r#"UPDATE provider_account_states SET
                     revision = revision + 1,
                     status = ?,
                     cooldown_until = ?,
                     last_error_kind = ?,
                     last_used_at = CASE WHEN ? THEN ? ELSE last_used_at END,
                     updated_at = ?
                   WHERE account_id = ? AND revision = ?
                   RETURNING *"#,
            )
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind)
            .bind(mark_used)
            .bind(&now_text)
            .bind(&now_text)
            .bind(account_id)
            .bind(i64::try_from(expected_revision)?)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query(
                r#"INSERT INTO provider_account_states
                   (account_id, revision, status, cooldown_until, last_error_kind, last_used_at, updated_at)
                   VALUES (?, 1, ?, ?, ?, ?, ?)
                   ON CONFLICT(account_id) DO NOTHING
                   RETURNING *"#,
            )
            .bind(account_id)
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind)
            .bind(&now_text)
            .bind(&now_text)
            .fetch_optional(&self.pool)
            .await?
        };
        let Some(row) = row else {
            return Err(format!(
                "Provider Account '{account_id}' revision 冲突：期望 {:?}",
                expected_revision
            )
            .into());
        };
        provider_account_state_from_sqlite_row(&row)
    }

    async fn get_provider_route_account_state(
        &self,
        route_id: &str,
        account_id: &str,
    ) -> Result<Option<ProviderRouteAccountStateRecord>, Box<dyn std::error::Error + Send + Sync>>
    {
        let row = sqlx::query(
            "SELECT * FROM provider_route_account_states WHERE route_id = ? AND account_id = ?",
        )
        .bind(route_id)
        .bind(account_id)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref()
            .map(provider_route_account_state_from_sqlite_row)
            .transpose()
    }

    async fn compare_and_set_provider_route_account_state(
        &self,
        route_id: &str,
        account_id: &str,
        mutation: ProviderAccountStateMutation,
    ) -> Result<ProviderRouteAccountStateRecord, Box<dyn std::error::Error + Send + Sync>> {
        if route_id.trim().is_empty() || account_id.trim().is_empty() {
            return Err("Model Route 与 Provider Account ID 不能为空".into());
        }
        let ProviderAccountStateMutation {
            expected_revision,
            status,
            cooldown_until,
            last_error_kind,
            mark_used,
        } = mutation;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let cooldown =
            cooldown_until.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let row = if let Some(expected_revision) = expected_revision {
            sqlx::query(
                r#"UPDATE provider_route_account_states SET
                     revision = revision + 1,
                     status = ?, cooldown_until = ?, last_error_kind = ?,
                     last_used_at = CASE WHEN ? THEN ? ELSE last_used_at END,
                     updated_at = ?
                   WHERE route_id = ? AND account_id = ? AND revision = ?
                   RETURNING *"#,
            )
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind.as_deref())
            .bind(mark_used)
            .bind(&now)
            .bind(&now)
            .bind(route_id)
            .bind(account_id)
            .bind(i64::try_from(expected_revision)?)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query(
                r#"INSERT INTO provider_route_account_states
                   (route_id, account_id, revision, status, cooldown_until,
                    last_error_kind, last_used_at, updated_at)
                   VALUES (?, ?, 1, ?, ?, ?, ?, ?)
                   ON CONFLICT(route_id, account_id) DO NOTHING
                   RETURNING *"#,
            )
            .bind(route_id)
            .bind(account_id)
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind.as_deref())
            .bind(&now)
            .bind(&now)
            .fetch_optional(&self.pool)
            .await?
        };
        let Some(row) = row else {
            return Err(format!(
                "Model Route '{route_id}' 的 Provider Account '{account_id}' revision 冲突：期望 {:?}",
                expected_revision
            )
            .into());
        };
        provider_route_account_state_from_sqlite_row(&row)
    }

    async fn delete_provider_account_records(
        &self,
        account_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM provider_route_account_states WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM provider_account_affinities WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM provider_refresh_leases WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM provider_model_catalog WHERE auth_account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        let deleted = sqlx::query("DELETE FROM provider_account_states WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            > 0;
        tx.commit().await?;
        Ok(deleted)
    }

    async fn get_provider_account_affinity(
        &self,
        route_id: &str,
        scope_key: &str,
    ) -> Result<Option<ProviderAccountAffinityRecord>, Box<dyn std::error::Error + Send + Sync>>
    {
        let row = sqlx::query(
            "SELECT * FROM provider_account_affinities WHERE route_id = ? AND scope_key = ?",
        )
        .bind(route_id)
        .bind(scope_key)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref()
            .map(provider_account_affinity_from_sqlite_row)
            .transpose()
    }

    async fn put_provider_account_affinity(
        &self,
        route_id: &str,
        scope_key: &str,
        account_id: &str,
    ) -> Result<ProviderAccountAffinityRecord, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO provider_account_affinities
               (route_id, scope_key, account_id, revision, updated_at)
               VALUES (?, ?, ?, 1, ?)
               ON CONFLICT(route_id, scope_key) DO UPDATE SET
                 account_id = excluded.account_id,
                 revision = provider_account_affinities.revision + 1,
                 updated_at = excluded.updated_at"#,
        )
        .bind(route_id)
        .bind(scope_key)
        .bind(account_id)
        .bind(now)
        .execute(&self.pool)
        .await?;
        let row = sqlx::query(
            "SELECT * FROM provider_account_affinities WHERE route_id = ? AND scope_key = ?",
        )
        .bind(route_id)
        .bind(scope_key)
        .fetch_one(&self.pool)
        .await?;
        provider_account_affinity_from_sqlite_row(&row)
    }

    async fn claim_provider_refresh_lease(
        &self,
        account_id: &str,
        owner_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<Option<ProviderRefreshLeaseRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now();
        if lease_expires_at <= now {
            return Err("Provider Refresh lease 必须在未来".into());
        }
        let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let expires = lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // Claim in one write statement. A read followed by a write in two
        // concurrent deferred transactions creates a SQLite snapshot-upgrade
        // race, which returns SQLITE_BUSY immediately even with busy_timeout.
        // RETURNING also tells the loser apart from a successful claimant
        // without opening a second transaction window.
        let row = sqlx::query(
            r#"INSERT INTO provider_refresh_leases
               (account_id, generation, owner_id, lease_expires_at, updated_at)
               VALUES (?, 1, ?, ?, ?)
               ON CONFLICT(account_id) DO UPDATE SET
                 generation = provider_refresh_leases.generation + 1,
                 owner_id = excluded.owner_id,
                 lease_expires_at = excluded.lease_expires_at,
                 updated_at = excluded.updated_at
               WHERE provider_refresh_leases.lease_expires_at <= ?
                  OR provider_refresh_leases.owner_id = excluded.owner_id
               RETURNING *"#,
        )
        .bind(account_id)
        .bind(owner_id)
        .bind(expires)
        .bind(&now_text)
        .bind(&now_text)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| provider_refresh_lease_from_sqlite_row(&row))
            .transpose()
    }

    async fn release_provider_refresh_lease(
        &self,
        account_id: &str,
        generation: u64,
        owner_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let result = sqlx::query(
            "DELETE FROM provider_refresh_leases WHERE account_id = ? AND generation = ? AND owner_id = ?",
        )
        .bind(account_id)
        .bind(i64::try_from(generation)?)
        .bind(owner_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}
