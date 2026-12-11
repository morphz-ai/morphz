use super::*;

pub(super) const NODE_PAIRING_SQLITE_MAX_ATTEMPTS: u32 = 3;

impl SqliteStore {
    pub(in crate::memory::sqlite) async fn pair_execution_node_once(
        &self,
        request: &PairExecutionNode,
        capabilities_json: &str,
        metadata_json: &str,
    ) -> Result<ExecutionNodeRecord, Box<dyn std::error::Error + Send + Sync>> {
        let mut tx = self.pool.begin().await?;

        // SQLite transactions start deferred. The old implementation read the
        // code before writing the Node, so concurrent pairings could all take
        // read snapshots and then fail their write upgrade with
        // SQLITE_BUSY_SNAPSHOT, which deliberately bypasses busy_timeout.
        // Claim the one-shot code with the first statement instead. This takes
        // the WAL writer slot up front, where busy_timeout can serialize the
        // short pairing transactions, and the claim rolls back atomically if
        // any later Node write fails.
        let pairing = sqlx::query(
            r#"UPDATE execution_node_pairing_codes
               SET consumed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
               WHERE code_hash = ? AND consumed_at IS NULL
                 AND julianday(expires_at) > julianday('now')
               RETURNING owner_principal_id"#,
        )
        .bind(&request.code_hash)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(pairing) = pairing else {
            let existing = sqlx::query(
                "SELECT consumed_at FROM execution_node_pairing_codes WHERE code_hash = ?",
            )
            .bind(&request.code_hash)
            .fetch_optional(&mut *tx)
            .await?;
            tx.commit().await?;
            let kind = match existing {
                None => NodePairingCodeErrorKind::Invalid,
                Some(row) if row.get::<Option<String>, _>("consumed_at").is_some() => {
                    NodePairingCodeErrorKind::Used
                }
                Some(_) => NodePairingCodeErrorKind::Expired,
            };
            return Err(NodePairingCodeError::new(kind).into());
        };
        let owner_principal_id: String = pairing.get("owner_principal_id");
        let now_text = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO execution_nodes
               (id, revision, owner_principal_id, name, status, device_key_fingerprint,
                device_public_key, device_token_hash, protocol_version, platform, capabilities_json,
                metadata_json, created_at, updated_at, last_seen_at)
               VALUES (?, 1, ?, ?, 'online', ?, ?, '', ?, ?, ?, ?, ?, ?, ?)"#,
        )
        .bind(&request.node_id)
        .bind(owner_principal_id)
        .bind(&request.name)
        .bind(&request.device_key_fingerprint)
        .bind(&request.device_public_key)
        .bind(i64::from(request.protocol_version))
        .bind(&request.platform)
        .bind(capabilities_json)
        .bind(metadata_json)
        .bind(&now_text)
        .bind(&now_text)
        .bind(&now_text)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query("SELECT * FROM execution_nodes WHERE id = ?")
            .bind(&request.node_id)
            .fetch_one(&mut *tx)
            .await?;
        let node = execution_node_from_row(&row)?;
        tx.commit().await?;
        Ok(node)
    }
}

#[async_trait::async_trait]
impl EdgeExecutionStore for SqliteStore {
    fn subscribe_browser_edge_jobs(&self) -> Option<tokio::sync::broadcast::Receiver<String>> {
        Some(self.browser_edge_jobs.subscribe())
    }
    async fn wait_for_edge_command_change(&self, timeout: std::time::Duration) {
        let _ = tokio::time::timeout(timeout, self.edge_command_notify.notified()).await;
    }

    async fn create_node_pairing_code(
        &self,
        pairing: NewNodePairingCode,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if pairing.code_hash.trim().is_empty() || pairing.owner_principal_id.trim().is_empty() {
            return Err("Node pairing code hash/owner 不能为空".into());
        }
        let now = Utc::now();
        if pairing.expires_at <= now {
            return Err("Node pairing code 必须在未来过期".into());
        }
        sqlx::query(
            "INSERT INTO execution_node_pairing_codes (code_hash, owner_principal_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        )
        .bind(pairing.code_hash)
        .bind(pairing.owner_principal_id)
        .bind(pairing.expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn pair_execution_node(
        &self,
        mut request: PairExecutionNode,
    ) -> Result<ExecutionNodeRecord, Box<dyn std::error::Error + Send + Sync>> {
        for (field, value) in [
            ("code_hash", request.code_hash.as_str()),
            ("node_id", request.node_id.as_str()),
            ("name", request.name.as_str()),
            (
                "device_key_fingerprint",
                request.device_key_fingerprint.as_str(),
            ),
            ("device_public_key", request.device_public_key.as_str()),
        ] {
            if value.trim().is_empty() {
                return Err(format!("Pair Execution Node {field} 不能为空").into());
            }
        }
        if !request.metadata.is_object() {
            return Err("Execution Node metadata 必须是 JSON object".into());
        }
        request.capabilities.sort();
        request.capabilities.dedup();
        let capabilities_json = serde_json::to_string(&request.capabilities)?;
        let metadata_json = serde_json::to_string(&request.metadata)?;
        let mut attempt = 1;
        let mut retry_delay = std::time::Duration::from_millis(25);
        loop {
            match self
                .pair_execution_node_once(&request, &capabilities_json, &metadata_json)
                .await
            {
                Ok(node) => return Ok(node),
                Err(error)
                    if attempt < NODE_PAIRING_SQLITE_MAX_ATTEMPTS
                        && is_transient_storage_contention(error.as_ref()) =>
                {
                    tracing::warn!(
                        node_id = %request.node_id,
                        attempt,
                        max_attempts = NODE_PAIRING_SQLITE_MAX_ATTEMPTS,
                        delay_ms = retry_delay.as_millis(),
                        error = %error,
                        event_code = "memory.sqlite.edge_pairing.store_slot_waiting",
                        "Edge pairing is waiting for a SQLite write slot; retrying the complete atomic pairing transaction"
                    );
                    tokio::time::sleep(retry_delay).await;
                    attempt += 1;
                    retry_delay = (retry_delay * 2).min(std::time::Duration::from_millis(100));
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn create_execution_node_challenge(
        &self,
        challenge: NewExecutionNodeChallenge,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if challenge.id.trim().is_empty()
            || challenge.node_id.trim().is_empty()
            || challenge.nonce_hash.trim().is_empty()
            || challenge.expires_at <= Utc::now()
        {
            return Err("Execution Node challenge is invalid".into());
        }
        let inserted = sqlx::query(
            r#"INSERT INTO execution_node_challenges
               (id, node_id, nonce_hash, expires_at, created_at)
               SELECT ?, ?, ?, ?, ? WHERE EXISTS (
                 SELECT 1 FROM execution_nodes WHERE id = ? AND status <> 'revoked'
               )"#,
        )
        .bind(&challenge.id)
        .bind(&challenge.node_id)
        .bind(&challenge.nonce_hash)
        .bind(challenge.expires_at.to_rfc3339())
        .bind(Utc::now().to_rfc3339())
        .bind(&challenge.node_id)
        .execute(&self.pool)
        .await?;
        if inserted.rows_affected() != 1 {
            return Err("Execution Node does not exist or has been revoked".into());
        }
        Ok(())
    }

    async fn consume_execution_node_challenge(
        &self,
        node_id: &str,
        challenge_id: &str,
        nonce_hash: &str,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339();
        let mut tx = self.pool.begin().await?;
        let updated = sqlx::query(
            r#"UPDATE execution_node_challenges SET consumed_at = ?
               WHERE id = ? AND node_id = ? AND nonce_hash = ?
                 AND consumed_at IS NULL AND expires_at > ?"#,
        )
        .bind(&now)
        .bind(challenge_id)
        .bind(node_id)
        .bind(nonce_hash)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        let node = if updated.rows_affected() == 1 {
            sqlx::query("SELECT * FROM execution_nodes WHERE id = ? AND status <> 'revoked'")
                .bind(node_id)
                .fetch_optional(&mut *tx)
                .await?
                .as_ref()
                .map(execution_node_from_row)
                .transpose()?
        } else {
            None
        };
        tx.commit().await?;
        Ok(node)
    }

    async fn issue_execution_node_connection_token(
        &self,
        node_id: &str,
        token_hash: &str,
        expires_at: DateTime<Utc>,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if token_hash.trim().is_empty() || expires_at <= Utc::now() {
            return Err("Execution Node connection token 参数无效".into());
        }
        sqlx::query(
            r#"UPDATE execution_nodes
               SET device_token_hash = ?, device_token_expires_at = ?
               WHERE id = ? AND status <> 'revoked'"#,
        )
        .bind(token_hash)
        .bind(expires_at.to_rfc3339())
        .bind(node_id)
        .execute(&self.pool)
        .await?;
        self.authenticate_execution_node(node_id, token_hash).await
    }

    async fn authenticate_execution_node(
        &self,
        node_id: &str,
        device_token_hash: &str,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            "SELECT * FROM execution_nodes WHERE id = ? AND device_token_hash = ? AND device_token_expires_at > ? AND status <> 'revoked'",
        )
        .bind(node_id)
        .bind(device_token_hash)
        .bind(Utc::now().to_rfc3339())
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(execution_node_from_row).transpose()
    }

    async fn heartbeat_execution_node(
        &self,
        node_id: &str,
        platform: Option<String>,
        mut capabilities: Vec<String>,
        metadata: JsonValue,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if !metadata.is_object() {
            return Err("Execution Node metadata 必须是 JSON object".into());
        }
        capabilities.sort();
        capabilities.dedup();
        let Some(current_row) = sqlx::query("SELECT * FROM execution_nodes WHERE id = ?")
            .bind(node_id)
            .fetch_optional(&self.pool)
            .await?
        else {
            return Ok(None);
        };
        let current = execution_node_from_row(&current_row)?;
        if current.status == ExecutionNodeStatus::Revoked {
            return Ok(Some(current));
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let changed = current.status != ExecutionNodeStatus::Online
            || current.platform != platform
            || current.capabilities != capabilities
            || current.metadata != metadata;
        let revision_delta = if changed { 1_i64 } else { 0_i64 };
        sqlx::query(
            r#"UPDATE execution_nodes SET revision = revision + ?, status = 'online',
               platform = ?, capabilities_json = ?, metadata_json = ?,
               updated_at = CASE WHEN ? THEN ? ELSE updated_at END, last_seen_at = ?
               WHERE id = ? AND status <> 'revoked'"#,
        )
        .bind(revision_delta)
        .bind(platform)
        .bind(serde_json::to_string(&capabilities)?)
        .bind(serde_json::to_string(&metadata)?)
        .bind(changed)
        .bind(&now)
        .bind(&now)
        .bind(node_id)
        .execute(&self.pool)
        .await?;
        let row = sqlx::query("SELECT * FROM execution_nodes WHERE id = ?")
            .bind(node_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(execution_node_from_row).transpose()
    }

    async fn get_owned_execution_node(
        &self,
        node_id: &str,
        principal_id: &str,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM execution_nodes WHERE id=? AND owner_principal_id=?")
            .bind(node_id)
            .bind(principal_id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(execution_node_from_row)
            .transpose()
    }
    async fn list_execution_nodes(
        &self,
        owner_principal_id: &str,
    ) -> Result<Vec<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query(
            "SELECT * FROM execution_nodes WHERE owner_principal_id = ? ORDER BY updated_at DESC, id",
        )
        .bind(owner_principal_id)
        .fetch_all(&self.pool)
        .await?
        .iter()
        .map(execution_node_from_row)
        .collect()
    }

    async fn revoke_execution_node(
        &self,
        node_id: &str,
        owner_principal_id: &str,
        expected_revision: u64,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        let updated = sqlx::query(
            r#"UPDATE execution_nodes SET revision = revision + 1, status = 'revoked', updated_at = ?
               WHERE id = ? AND owner_principal_id = ? AND revision = ?"#,
        )
        .bind(&now)
        .bind(node_id)
        .bind(owner_principal_id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 1 {
            sqlx::query(
                r#"UPDATE execution_targets
                   SET revision = revision + 1, status = 'offline', updated_at = ?
                   WHERE provider_node_id = ? AND status = 'online'"#,
            )
            .bind(&now)
            .bind(node_id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                r#"UPDATE edge_execution_commands
                   SET revision = revision + 1,
                       status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE 'lost' END,
                       error = CASE
                           WHEN status = 'queued' THEN 'Edge Node was revoked before command claim'
                           ELSE 'Edge Node was revoked while command outcome was not durable'
                       END,
                       finished_at = ?, updated_at = ?
                   WHERE provider_node_id = ?
                     AND status IN ('queued', 'claimed', 'cancel_requested')"#,
            )
            .bind(&now)
            .bind(&now)
            .bind(node_id)
            .execute(&mut *tx)
            .await?;
        }
        let row =
            sqlx::query("SELECT * FROM execution_nodes WHERE id = ? AND owner_principal_id = ?")
                .bind(node_id)
                .bind(owner_principal_id)
                .fetch_optional(&mut *tx)
                .await?;
        let node = row.as_ref().map(execution_node_from_row).transpose()?;
        tx.commit().await?;
        if updated.rows_affected() == 1 {
            self.edge_command_notify.notify_waiters();
        }
        Ok(node)
    }

    async fn rotate_execution_node_key(
        &self,
        node_id: &str,
        expected_revision: u64,
        device_key_fingerprint: &str,
        device_public_key: &str,
    ) -> Result<ExecutionNodeMutation, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query("SELECT * FROM execution_nodes WHERE id = ?")
            .bind(node_id)
            .fetch_optional(&self.pool)
            .await?;
        let Some(row) = row else {
            return Ok(ExecutionNodeMutation::NotFound);
        };
        let current = execution_node_from_row(&row)?;
        if current.revision != expected_revision || current.status == ExecutionNodeStatus::Revoked {
            return Ok(ExecutionNodeMutation::Conflict { current });
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE execution_nodes SET revision = revision + 1,
               device_key_fingerprint = ?, device_public_key = ?,
               device_token_hash = '', device_token_expires_at = NULL, updated_at = ?
               WHERE id = ? AND revision = ? AND status <> 'revoked'"#,
        )
        .bind(device_key_fingerprint)
        .bind(device_public_key)
        .bind(now)
        .bind(node_id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        let row = sqlx::query("SELECT * FROM execution_nodes WHERE id = ?")
            .bind(node_id)
            .fetch_one(&self.pool)
            .await?;
        let current = execution_node_from_row(&row)?;
        if updated.rows_affected() == 1 {
            Ok(ExecutionNodeMutation::Updated(current))
        } else {
            Ok(ExecutionNodeMutation::Conflict { current })
        }
    }

    async fn create_edge_command(
        &self,
        command: NewEdgeCommand,
    ) -> Result<EdgeCommandRecord, Box<dyn std::error::Error + Send + Sync>> {
        for (field, value) in [
            ("job_id", command.job_id.as_str()),
            ("target_id", command.target_id.as_str()),
            ("provider_node_id", command.provider_node_id.as_str()),
            ("tool_name", command.tool_name.as_str()),
        ] {
            if value.trim().is_empty() {
                return Err(format!("Edge Command {field} 不能为空").into());
            }
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let inserted = sqlx::query(
            r#"INSERT OR IGNORE INTO edge_execution_commands
               (job_id, revision, target_id, provider_node_id, tool_name, arguments, route_json,
                status, created_at, updated_at)
               VALUES (?, 1, ?, ?, ?, ?, ?, 'queued', ?, ?)"#,
        )
        .bind(&command.job_id)
        .bind(&command.target_id)
        .bind(&command.provider_node_id)
        .bind(&command.tool_name)
        .bind(&command.arguments)
        .bind(serde_json::to_string(&command.route)?)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1;
        let row = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(&command.job_id)
            .fetch_one(&self.pool)
            .await?;
        let current = edge_command_from_row(&row)?;
        if current.target_id != command.target_id
            || current.provider_node_id != command.provider_node_id
            || current.tool_name != command.tool_name
            || current.arguments != command.arguments
            || current.route != command.route
        {
            return Err(format!(
                "Edge Command '{}' 的确定性身份被不同请求复用",
                command.job_id
            )
            .into());
        }
        if inserted {
            self.edge_command_notify.notify_one();
            if crate::browser_edge::is_browser_edge(&current.provider_node_id) {
                let _ = self
                    .browser_edge_jobs
                    .send(current.provider_node_id.clone());
            }
        }
        Ok(current)
    }

    async fn get_edge_command(
        &self,
        job_id: &str,
    ) -> Result<Option<EdgeCommandRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(edge_command_from_row)
            .transpose()
    }

    async fn claim_edge_command(
        &self,
        provider_node_id: &str,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
        max_in_flight: usize,
    ) -> Result<Option<EdgeCommandRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if max_in_flight == 0 {
            return Err("Edge Node max_in_flight 必须大于 0".into());
        }
        let now = Utc::now();
        let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let lease_text = lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // The HTTP long-poll path calls this after a process notification or
        // a low-frequency durable fallback. Keep the empty queue entirely on
        // the read side: SQLite's single Writer must not be acquired merely
        // to discover that no work exists.
        let readiness = sqlx::query(
            r#"SELECT
                 EXISTS(SELECT 1 FROM edge_execution_commands
                        WHERE provider_node_id = ? AND status = 'claimed'
                          AND lease_expires_at <= ?) AS has_expired,
                 EXISTS(SELECT 1 FROM edge_execution_commands
                        WHERE provider_node_id = ? AND status = 'queued') AS has_queued,
                 (SELECT COUNT(*) FROM edge_execution_commands
                  WHERE provider_node_id = ?
                    AND status IN ('claimed', 'cancel_requested')
                    AND COALESCE(claimed_by, '') <> ?) AS active"#,
        )
        .bind(provider_node_id)
        .bind(&now_text)
        .bind(provider_node_id)
        .bind(provider_node_id)
        .bind(EDGE_APPROVAL_WAIT_CLAIMED_BY)
        .fetch_one(&self.pool)
        .await?;
        let has_expired = readiness.get::<i64, _>("has_expired") != 0;
        let has_queued = readiness.get::<i64, _>("has_queued") != 0;
        let active = usize::try_from(readiness.get::<i64, _>("active"))?;
        if !has_expired && (!has_queued || active >= max_in_flight) {
            return Ok(None);
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            r#"UPDATE edge_execution_commands
               SET revision = revision + 1,
                   status = CASE WHEN side_effect_started_at IS NULL THEN 'queued' ELSE 'lost' END,
                   claimed_by = CASE WHEN side_effect_started_at IS NULL THEN NULL ELSE claimed_by END,
                   claim_token = CASE WHEN side_effect_started_at IS NULL THEN NULL ELSE claim_token END,
                   lease_expires_at = CASE WHEN side_effect_started_at IS NULL THEN NULL ELSE lease_expires_at END,
                   finished_at = CASE WHEN side_effect_started_at IS NULL THEN NULL ELSE ? END,
                   error = CASE WHEN side_effect_started_at IS NULL THEN error ELSE 'Edge Worker lease expired after side-effect boundary' END,
                   updated_at = ?
               WHERE provider_node_id = ? AND status = 'claimed' AND lease_expires_at <= ?"#,
        )
        .bind(&now_text)
        .bind(&now_text)
        .bind(provider_node_id)
        .bind(&now_text)
        .execute(&mut *tx)
        .await?;
        let active = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM edge_execution_commands WHERE provider_node_id = ? AND status IN ('claimed', 'cancel_requested') AND COALESCE(claimed_by, '') <> ?",
        )
        .bind(provider_node_id)
        .bind(EDGE_APPROVAL_WAIT_CLAIMED_BY)
        .fetch_one(&mut *tx)
        .await?;
        if usize::try_from(active)? >= max_in_flight {
            tx.commit().await?;
            return Ok(None);
        }
        let candidate = sqlx::query(
            r#"SELECT job_id, revision FROM edge_execution_commands
               WHERE provider_node_id = ? AND status = 'queued'
               ORDER BY created_at, job_id LIMIT 1"#,
        )
        .bind(provider_node_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(candidate) = candidate else {
            tx.commit().await?;
            return Ok(None);
        };
        let job_id: String = candidate.get("job_id");
        let revision: i64 = candidate.get("revision");
        let updated = sqlx::query(
            r#"UPDATE edge_execution_commands SET revision = revision + 1, status = 'claimed',
               claimed_by = ?, claim_token = ?, lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
               WHERE job_id = ? AND revision = ? AND status = 'queued'"#,
        )
        .bind(worker_id)
        .bind(claim_token)
        .bind(lease_text)
        .bind(&now_text)
        .bind(&now_text)
        .bind(&job_id)
        .bind(revision)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            tx.commit().await?;
            return Ok(None);
        }
        let row = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_one(&mut *tx)
            .await?;
        let command = edge_command_from_row(&row)?;
        tx.commit().await?;
        Ok(Some(command))
    }

    async fn heartbeat_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
        side_effect_started: bool,
        progress: Option<String>,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>> {
        let Some(current) = self.get_edge_command(job_id).await? else {
            return Ok(EdgeCommandMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.claim_token.as_deref() != Some(claim_token)
            || current.status != EdgeCommandStatus::Claimed
        {
            return Ok(EdgeCommandMutation::Conflict { current });
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE edge_execution_commands SET revision = revision + 1,
               lease_expires_at = ?, heartbeat_at = ?,
               side_effect_started_at = CASE WHEN ? THEN COALESCE(side_effect_started_at, ?) ELSE side_effect_started_at END,
               progress = COALESCE(?, progress), updated_at = ?
               WHERE job_id = ? AND revision = ? AND status = 'claimed' AND claim_token = ?"#,
        )
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&now)
        .bind(side_effect_started)
        .bind(&now)
        .bind(progress)
        .bind(&now)
        .bind(job_id)
        .bind(i64::try_from(expected_revision)?)
        .bind(claim_token)
        .execute(&self.pool)
        .await?;
        let current = self
            .get_edge_command(job_id)
            .await?
            .ok_or("Edge Command 在 heartbeat 后消失")?;
        if updated.rows_affected() == 1 {
            Ok(EdgeCommandMutation::Updated(current))
        } else {
            Ok(EdgeCommandMutation::Conflict { current })
        }
    }

    async fn append_edge_command_output(
        &self,
        job_id: &str,
        claim_token: &str,
        stream: EdgeOutputStream,
        text: &str,
    ) -> Result<EdgeCommandOutputChunk, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let row = sqlx::query(
            r#"INSERT INTO edge_command_output_chunks
               (job_id, sequence, stream, text, created_at)
               SELECT ?, COALESCE((SELECT MAX(sequence) FROM edge_command_output_chunks WHERE job_id = ?), 0) + 1,
                      ?, ?, ?
               WHERE EXISTS (
                   SELECT 1 FROM edge_execution_commands
                   WHERE job_id = ? AND status = 'claimed' AND claim_token = ?
               )
               RETURNING *"#,
        )
        .bind(job_id)
        .bind(job_id)
        .bind(stream.as_str())
        .bind(text)
        .bind(now)
        .bind(job_id)
        .bind(claim_token)
        .fetch_optional(&self.pool)
        .await?;
        match row {
            Some(row) => edge_output_chunk_from_row(&row),
            None => Err(format!(
                "Edge Command '{}' 不存在、未处于 claimed，或 claim token 已失效",
                job_id
            )
            .into()),
        }
    }

    async fn list_edge_command_output(
        &self,
        job_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> Result<Vec<EdgeCommandOutputChunk>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT * FROM edge_command_output_chunks
               WHERE job_id = ? AND sequence > ?
               ORDER BY sequence ASC LIMIT ?"#,
        )
        .bind(job_id)
        .bind(i64::try_from(after_sequence)?)
        .bind(i64::try_from(limit.clamp(1, 1_000))?)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(edge_output_chunk_from_row).collect()
    }

    async fn finish_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        status: EdgeCommandStatus,
        output: Option<String>,
        error: Option<String>,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>> {
        if !status.is_terminal() {
            return Err("finish Edge Command 只接受终态".into());
        }
        let Some(current) = self.get_edge_command(job_id).await? else {
            return Ok(EdgeCommandMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.claim_token.as_deref() != Some(claim_token)
            || !matches!(
                current.status,
                EdgeCommandStatus::Claimed | EdgeCommandStatus::CancelRequested
            )
        {
            return Ok(EdgeCommandMutation::Conflict { current });
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE edge_execution_commands SET revision = revision + 1, status = ?, output = ?,
               error = ?, updated_at = ?, finished_at = ?
               WHERE job_id = ? AND revision = ? AND claim_token = ?
                 AND status IN ('claimed', 'cancel_requested')"#,
        )
        .bind(status.as_str())
        .bind(output)
        .bind(error)
        .bind(&now)
        .bind(&now)
        .bind(job_id)
        .bind(i64::try_from(expected_revision)?)
        .bind(claim_token)
        .execute(&self.pool)
        .await?;
        let current = self
            .get_edge_command(job_id)
            .await?
            .ok_or("Edge Command 在终态提交后消失")?;
        if updated.rows_affected() == 1 {
            self.edge_command_notify.notify_one();
            Ok(EdgeCommandMutation::Updated(current))
        } else {
            Ok(EdgeCommandMutation::Conflict { current })
        }
    }

    async fn request_edge_command_cancel(
        &self,
        job_id: &str,
    ) -> Result<Option<EdgeCommandRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"UPDATE edge_execution_commands SET revision = revision + 1,
               status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE 'cancel_requested' END,
               finished_at = CASE WHEN status = 'queued' THEN ? ELSE finished_at END,
               updated_at = ? WHERE job_id = ? AND status IN ('queued', 'claimed')"#,
        )
        .bind(&now)
        .bind(&now)
        .bind(job_id)
        .execute(&self.pool)
        .await?;
        self.get_edge_command(job_id).await
    }

    async fn reconcile_edge_execution(
        &self,
        now: DateTime<Utc>,
        node_stale_before: DateTime<Utc>,
    ) -> Result<EdgeReconciliationReport, Box<dyn std::error::Error + Send + Sync>> {
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let stale_before = node_stale_before.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        let nodes = sqlx::query(
            r#"UPDATE execution_nodes SET revision = revision + 1, status = 'offline', updated_at = ?
               WHERE status = 'online' AND (last_seen_at IS NULL OR last_seen_at < ?)"#,
        )
        .bind(&now)
        .bind(&stale_before)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        let targets = sqlx::query(
            r#"UPDATE execution_targets SET revision = revision + 1, status = 'offline', updated_at = ?
               WHERE status = 'online' AND provider_node_id IN (
                   SELECT id FROM execution_nodes WHERE status IN ('offline', 'revoked')
               )"#,
        )
        .bind(&now)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        let (requeued, browser_job_requeued) = {
            use futures_util::TryStreamExt;
            let mut rows = sqlx::query_scalar::<_, String>(
                r#"UPDATE edge_execution_commands SET revision = revision + 1, status = 'queued',
               claimed_by = NULL, claim_token = NULL, lease_expires_at = NULL,
               heartbeat_at = NULL, updated_at = ?
               WHERE status = 'claimed' AND lease_expires_at <= ?
                 AND side_effect_started_at IS NULL
               RETURNING provider_node_id"#,
            )
            .bind(&now)
            .bind(&now)
            .fetch(&mut *tx);
            let (mut count, mut browser) = (0, false);
            while let Some(node) = rows.try_next().await? {
                count += 1;
                browser |= crate::browser_edge::is_browser_edge(&node);
            }
            (count, browser)
        };
        let lost = sqlx::query(
            r#"UPDATE edge_execution_commands SET revision = revision + 1, status = 'lost',
               error = 'Edge Worker lease expired after side-effect boundary or cancellation request',
               finished_at = ?, updated_at = ?
               WHERE lease_expires_at <= ? AND (
                   (status = 'claimed' AND side_effect_started_at IS NOT NULL)
                   OR status = 'cancel_requested'
               )"#,
        )
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        if requeued > 0 {
            self.edge_command_notify.notify_waiters();
        }
        if browser_job_requeued {
            let _ = self.browser_edge_jobs.send("*".into());
        }
        Ok(EdgeReconciliationReport {
            nodes_marked_offline: nodes,
            targets_marked_offline: targets,
            commands_requeued: requeued,
            commands_marked_lost: lost,
            browser_job_requeued,
        })
    }

    async fn escalate_edge_command_approval(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        escalation: JsonValue,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>> {
        if claim_token.trim().is_empty() {
            return Err("escalate Edge Command claim_token 不能为空".into());
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE edge_execution_commands SET revision = revision WHERE job_id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        let Some(row) = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(EdgeCommandMutation::NotFound);
        };
        let current = edge_command_from_row(&row)?;
        if current.status == EdgeCommandStatus::Claimed
            && current.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY)
            && current.route.get(EDGE_PENDING_APPROVAL_ESCALATION_KEY) == Some(&escalation)
        {
            tx.commit().await?;
            return Ok(EdgeCommandMutation::Updated(current));
        }
        if current.revision != expected_revision
            || current.claim_token.as_deref() != Some(claim_token)
            || current.status != EdgeCommandStatus::Claimed
        {
            tx.commit().await?;
            return Ok(EdgeCommandMutation::Conflict { current });
        }
        if current.side_effect_started_at.is_some() {
            tx.rollback().await?;
            return Err("Edge Command 已进入副作用边界，不能再回传控制面审批".into());
        }
        let mut route = match current.route {
            JsonValue::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        route.insert(EDGE_PENDING_APPROVAL_ESCALATION_KEY.to_string(), escalation);
        let route_json = serde_json::to_string(&JsonValue::Object(route))?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE edge_execution_commands
               SET revision = revision + 1,
                   claimed_by = ?,
                   claim_token = NULL,
                   lease_expires_at = NULL,
                   progress = 'waiting for control-plane approval',
                   route_json = ?,
                   updated_at = ?
               WHERE job_id = ? AND revision = ? AND status = 'claimed'
                 AND claim_token = ? AND side_effect_started_at IS NULL"#,
        )
        .bind(EDGE_APPROVAL_WAIT_CLAIMED_BY)
        .bind(route_json)
        .bind(&now)
        .bind(job_id)
        .bind(i64::try_from(expected_revision)?)
        .bind(claim_token)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_one(&mut *tx)
            .await?;
        let current = edge_command_from_row(&row)?;
        tx.commit().await?;
        if updated.rows_affected() == 1 {
            self.edge_command_notify.notify_waiters();
            Ok(EdgeCommandMutation::Updated(current))
        } else {
            Ok(EdgeCommandMutation::Conflict { current })
        }
    }

    async fn requeue_edge_command_with_authority(
        &self,
        job_id: &str,
        expected_revision: u64,
        authority: JsonValue,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE edge_execution_commands SET revision = revision WHERE job_id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        let Some(row) = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(EdgeCommandMutation::NotFound);
        };
        let current = edge_command_from_row(&row)?;
        if current.revision != expected_revision
            || current.status != EdgeCommandStatus::Claimed
            || current.claimed_by.as_deref() != Some(EDGE_APPROVAL_WAIT_CLAIMED_BY)
        {
            tx.commit().await?;
            return Ok(EdgeCommandMutation::Conflict { current });
        }
        let mut route = match current.route {
            JsonValue::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        route.remove(EDGE_PENDING_APPROVAL_ESCALATION_KEY);
        route.insert(EDGE_EXECUTION_AUTHORITY_KEY.to_string(), authority);
        let route_json = serde_json::to_string(&JsonValue::Object(route))?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE edge_execution_commands
               SET revision = revision + 1,
                   status = 'queued',
                   claimed_by = NULL,
                   claim_token = NULL,
                   lease_expires_at = NULL,
                   progress = 'control-plane approval granted; queued for Edge execution',
                   route_json = ?,
                   updated_at = ?
               WHERE job_id = ? AND revision = ? AND status = 'claimed' AND claimed_by = ?"#,
        )
        .bind(route_json)
        .bind(&now)
        .bind(job_id)
        .bind(i64::try_from(expected_revision)?)
        .bind(EDGE_APPROVAL_WAIT_CLAIMED_BY)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_one(&mut *tx)
            .await?;
        let current = edge_command_from_row(&row)?;
        tx.commit().await?;
        if updated.rows_affected() == 1 {
            self.edge_command_notify.notify_waiters();
            if current.status == EdgeCommandStatus::Queued
                && crate::browser_edge::is_browser_edge(&current.provider_node_id)
            {
                let _ = self
                    .browser_edge_jobs
                    .send(current.provider_node_id.clone());
            }
            Ok(EdgeCommandMutation::Updated(current))
        } else {
            Ok(EdgeCommandMutation::Conflict { current })
        }
    }

    async fn cancel_waiting_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        error: String,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE edge_execution_commands SET revision = revision WHERE job_id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        let Some(row) = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.commit().await?;
            return Ok(EdgeCommandMutation::NotFound);
        };
        let current = edge_command_from_row(&row)?;
        if current.revision != expected_revision
            || !matches!(
                current.status,
                EdgeCommandStatus::Claimed | EdgeCommandStatus::CancelRequested
            )
            || current.claimed_by.as_deref() != Some(EDGE_APPROVAL_WAIT_CLAIMED_BY)
        {
            tx.commit().await?;
            return Ok(EdgeCommandMutation::Conflict { current });
        }
        let mut route = match current.route {
            JsonValue::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        route.remove(EDGE_PENDING_APPROVAL_ESCALATION_KEY);
        let route_json = serde_json::to_string(&JsonValue::Object(route))?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let updated = sqlx::query(
            r#"UPDATE edge_execution_commands
               SET revision = revision + 1,
                   status = 'cancelled',
                   claimed_by = NULL,
                   claim_token = NULL,
                   lease_expires_at = NULL,
                   error = ?,
                   finished_at = ?,
                   route_json = ?,
                   updated_at = ?
               WHERE job_id = ? AND revision = ?
                 AND status IN ('claimed', 'cancel_requested')
                 AND claimed_by = ?"#,
        )
        .bind(error)
        .bind(&now)
        .bind(route_json)
        .bind(&now)
        .bind(job_id)
        .bind(i64::try_from(expected_revision)?)
        .bind(EDGE_APPROVAL_WAIT_CLAIMED_BY)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query("SELECT * FROM edge_execution_commands WHERE job_id = ?")
            .bind(job_id)
            .fetch_one(&mut *tx)
            .await?;
        let current = edge_command_from_row(&row)?;
        tx.commit().await?;
        if updated.rows_affected() == 1 {
            self.edge_command_notify.notify_waiters();
            Ok(EdgeCommandMutation::Updated(current))
        } else {
            Ok(EdgeCommandMutation::Conflict { current })
        }
    }
}
