use super::*;

impl MorphzRuntime {
    pub(crate) fn computer(&self) -> &std::sync::Arc<crate::computer_use::Computer> {
        &self.inner.computer
    }

    pub(crate) async fn authorize_computer_window(
        &self,
        job: &crate::memory::ExecutionJobRecord,
        target: &crate::memory::ExecutionTargetRecord,
    ) -> Result<(), RuntimeError> {
        let thread = self
            .session_thread_by_id(&job.session_id, &job.thread_id)
            .await?
            .ok_or("computer task not found")?;
        if thread.lifecycle != crate::memory::ThreadLifecycle::Open
            || thread.target_id.as_ref() != Some(&target.id)
            || thread.agent_id != job.agent_id
            || thread.context_id != job.context_id
            || thread.initiating_principal_id != job.initiating_principal_id
        {
            return Err("computer task is no longer active on this node".into());
        }
        self.inner
            .execution_targets
            .ensure_target_authorized(
                target,
                job.initiating_principal_id.as_deref(),
                &job.agent_id,
                &job.context_id,
                &job.thread_id,
            )
            .await
    }

    pub fn agent(&self, id: impl Into<String>) -> AgentHandle {
        AgentHandle {
            runtime: self.clone(),
            id: id.into(),
        }
    }

    pub fn context(&self, id: impl Into<String>) -> ContextHandle {
        ContextHandle {
            runtime: self.clone(),
            id: id.into(),
        }
    }

    pub fn session(&self, id: impl Into<String>) -> SessionHandle {
        SessionHandle {
            runtime: self.clone(),
            id: id.into(),
        }
    }

    pub async fn ensure_session(&self, session: NewSession) -> Result<SessionHandle, RuntimeError> {
        let id = session.id.clone();
        let session = self.inner.store.ensure_session(session).await?;
        self.bind_default_principal(&session.id).await?;
        self.inner
            .orchestrator
            .register_session_context(&session.id, &session.context_id);
        Ok(self.session(id))
    }

    pub async fn ensure_agent(&self, agent: NewAgent) -> Result<AgentRecord, RuntimeError> {
        let record = self.inner.store.ensure_agent(agent).await?;
        self.inner
            .store
            .initialize_agent_provider_policy(&record.id, AgentProviderPolicyMode::Inherit, &[])
            .await?;
        Ok(record)
    }

    pub async fn ensure_context(
        &self,
        context: NewCognitiveContext,
    ) -> Result<CognitiveContextRecord, RuntimeError> {
        self.inner.store.ensure_context(context).await
    }

    pub async fn create_agent_bundle(
        &self,
        agent: NewAgent,
        context: NewCognitiveContext,
        session: NewSession,
    ) -> Result<AgentBootstrapRecord, RuntimeError> {
        let bundle = self
            .inner
            .store
            .create_agent_bundle(agent, context, session)
            .await?;
        self.inner
            .store
            .initialize_agent_provider_policy(
                &bundle.agent.id,
                AgentProviderPolicyMode::Inherit,
                &[],
            )
            .await?;
        self.bind_default_principal(&bundle.initial_session.id)
            .await?;
        self.inner.orchestrator.register_session_context(
            &bundle.initial_session.id,
            &bundle.initial_session.context_id,
        );
        Ok(bundle)
    }

    pub async fn list_agents(&self, archived: bool) -> Result<Vec<AgentRecord>, RuntimeError> {
        self.inner.store.list_agents(archived).await
    }

    pub async fn get_agent(&self, id: &str) -> Result<Option<AgentRecord>, RuntimeError> {
        self.inner.store.get_agent(id).await
    }

    /// Trusted control-plane boundary. Network adapters must authenticate an
    /// operator; ordinary model tools never receive this capability.
    pub async fn get_custom(
        &self,
        key: &crate::context::CustomKey,
    ) -> Result<Option<crate::context::Custom>, RuntimeError> {
        self.inner.store.get_custom(key).await
    }

    /// Trusted operator read of an immutable authoring revision. Zero means
    /// unconfigured; model tools are not granted this control-plane API.
    pub async fn get_custom_revision(
        &self,
        key: &crate::context::CustomKey,
        revision: u64,
    ) -> Result<Option<crate::context::Custom>, RuntimeError> {
        self.inner.store.get_custom_revision(key, revision).await
    }

    pub async fn custom_metadata_page(
        &self,
        agent: &str,
        scope: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::context::CustomPage, RuntimeError> {
        self.inner
            .store
            .custom_metadata_page(agent, scope, cursor, limit)
            .await
    }

    pub async fn list_custom(
        &self,
        agent_id: &str,
        principal_scope: Option<&str>,
    ) -> Result<Vec<crate::context::Custom>, RuntimeError> {
        self.inner
            .store
            .list_custom(agent_id, principal_scope)
            .await
    }

    pub async fn put_custom_as_operator(
        &self,
        command: crate::context::PutCustomCommand,
        actor_authority_id: &str,
    ) -> Result<crate::context::CustomMutation, RuntimeError> {
        self.inner
            .store
            .put_custom(command, actor_authority_id)
            .await
    }

    pub async fn thread_custom_as_operator(
        &self,
        thread_id: &str,
    ) -> Result<Option<crate::context::ThreadCustomManifest>, RuntimeError> {
        self.inner.store.get_thread_custom(thread_id).await
    }

    /// Return the Auth Accounts that this Agent's operator has made
    /// available. Principals are deliberately absent from this authority.
    pub async fn agent_provider_bindings(
        &self,
        agent_id: &str,
    ) -> Result<AgentProviderBindingSet, RuntimeError> {
        let agent_id = agent_id.trim();
        if agent_id.is_empty() {
            return Err("Agent ID cannot be empty".into());
        }
        if self.inner.store.get_agent(agent_id).await?.is_none() {
            return Err(format!("Agent '{agent_id}' does not exist").into());
        }
        let mut policy = self
            .inner
            .store
            .get_agent_provider_bindings(agent_id)
            .await?
            .ok_or_else(|| -> RuntimeError {
                format!("Agent '{agent_id}' Provider policy is not initialized").into()
            })?;
        if policy.mode == AgentProviderPolicyMode::Inherit {
            policy.bindings = self
                .provider_catalog_config()?
                .auth_accounts
                .iter()
                .filter(|(id, account)| account.enabled && !policy.excluded_accounts.contains(id))
                .map(|(id, _)| AgentProviderBindingRecord {
                    agent_id: agent_id.to_string(),
                    account_id: id.clone(),
                    bound_at: policy.created_at,
                })
                .collect();
        }
        Ok(policy)
    }

    /// Operator-only replacement of inheritance or an explicit allowlist.
    pub async fn set_agent_provider_policy(
        &self,
        agent_id: &str,
        mode: AgentProviderPolicyMode,
        account_ids: &[String],
        expected_revision: Option<u64>,
    ) -> Result<AgentProviderBindingSet, RuntimeError> {
        let agent_id = agent_id.trim();
        self.agent_provider_bindings(agent_id).await?;
        if mode == AgentProviderPolicyMode::Inherit && !account_ids.is_empty() {
            return Err("Inherited Provider policy cannot contain explicit accounts".into());
        }
        let catalog = self.provider_catalog_config()?;
        for account_id in account_ids {
            if !catalog.auth_accounts.contains_key(account_id.trim()) {
                return Err(format!("Auth Account '{account_id}' does not exist").into());
            }
        }
        let previous = self
            .inner
            .store
            .get_agent_provider_bindings(agent_id)
            .await?;
        let policy = self
            .inner
            .store
            .set_agent_provider_policy(agent_id, mode, account_ids, expected_revision)
            .await?;
        if previous.as_ref().map(|policy| policy.revision) != Some(policy.revision) {
            self.publish_model_configuration_changed("agent_provider_policy_changed")
                .await?;
        }
        self.agent_provider_bindings(agent_id).await
    }

    /// Associate one reusable Provider Account with an Agent. The Account
    /// remains a single credential/login authority and may be associated with
    /// several Agents owned by the same operator.
    pub async fn bind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> Result<AgentProviderBindingSet, RuntimeError> {
        let agent_id = agent_id.trim();
        let account_id = account_id.trim();
        if agent_id.is_empty() || account_id.is_empty() {
            return Err("Agent ID and Provider Account ID cannot be empty".into());
        }
        if self.inner.store.get_agent(agent_id).await?.is_none() {
            return Err(format!("Agent '{agent_id}' does not exist").into());
        }
        if !self
            .provider_catalog_config()?
            .auth_accounts
            .contains_key(account_id)
        {
            return Err(format!("Auth Account '{account_id}' does not exist").into());
        }
        let previous = self
            .inner
            .store
            .get_agent_provider_bindings(agent_id)
            .await?;
        let bindings = self
            .inner
            .store
            .bind_agent_provider_account(agent_id, account_id)
            .await?;
        if previous.as_ref().map(|policy| policy.revision) != Some(bindings.revision) {
            self.publish_model_configuration_changed("agent_provider_account_bound")
                .await?;
        }
        self.agent_provider_bindings(agent_id).await
    }

    pub async fn unbind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> Result<AgentProviderBindingSet, RuntimeError> {
        let agent_id = agent_id.trim();
        let account_id = account_id.trim();
        if agent_id.is_empty() || account_id.is_empty() {
            return Err("Agent ID and Provider Account ID cannot be empty".into());
        }
        if self.inner.store.get_agent(agent_id).await?.is_none() {
            return Err(format!("Agent '{agent_id}' does not exist").into());
        }
        let previous = self
            .inner
            .store
            .get_agent_provider_bindings(agent_id)
            .await?;
        let bindings = self
            .inner
            .store
            .unbind_agent_provider_account(agent_id, account_id)
            .await?;
        if previous.as_ref().map(|policy| policy.revision) != Some(bindings.revision) {
            self.publish_model_configuration_changed("agent_provider_account_unbound")
                .await?;
        }
        self.agent_provider_bindings(agent_id).await
    }

    pub async fn provider_account_agent_bindings(
        &self,
        account_id: &str,
    ) -> Result<Vec<AgentProviderBindingRecord>, RuntimeError> {
        let account_id = account_id.trim();
        if account_id.is_empty() {
            return Err("Provider Account ID cannot be empty".into());
        }
        self.inner
            .store
            .list_provider_account_agent_bindings(account_id)
            .await
    }

    pub async fn create_context(
        &self,
        context: NewCognitiveContext,
    ) -> Result<CognitiveContextRecord, RuntimeError> {
        self.inner.store.create_context(context).await
    }

    pub async fn get_context(
        &self,
        id: &str,
    ) -> Result<Option<CognitiveContextRecord>, RuntimeError> {
        self.inner.store.get_context(id).await
    }

    pub async fn list_contexts(
        &self,
        archived: bool,
    ) -> Result<Vec<CognitiveContextRecord>, RuntimeError> {
        self.inner.store.list_contexts(archived).await
    }

    pub async fn update_context(
        &self,
        id: &str,
        update: ContextUpdate,
    ) -> Result<Option<CognitiveContextRecord>, RuntimeError> {
        let Some(existing) = self.inner.store.get_context(id).await? else {
            return Ok(None);
        };
        if update.status == Some(crate::memory::SessionStatus::Archived) {
            let agent = self.inner.store.get_agent(&existing.agent_id).await?;
            if agent
                .as_ref()
                .is_some_and(|agent| agent.root_context_id == id)
            {
                return Err(format!(
                    "Context '{id}' is the root Context of Agent '{}' and cannot be archived",
                    existing.agent_id
                )
                .into());
            }
        }
        self.inner.store.update_context(id, update).await
    }

    pub async fn register_execution_target(
        &self,
        registration: ExecutionTargetRegistration,
    ) -> Result<ExecutionTargetRecord, RuntimeError> {
        self.inner
            .store
            .register_execution_target(registration)
            .await
    }

    pub async fn get_execution_target(
        &self,
        target_id: &str,
    ) -> Result<Option<ExecutionTargetRecord>, RuntimeError> {
        Ok(self
            .inner
            .store
            .get_execution_target(target_id)
            .await?
            .map(crate::browser_use::live_target))
    }

    pub(crate) async fn set_browser_target_name(
        &self,
        id: &str,
        principal_id: &str,
        session_id: &str,
        name: &str,
    ) -> Result<(), RuntimeError> {
        self.inner
            .store
            .set_browser_target_name(id, principal_id, session_id, name)
            .await
    }

    pub async fn list_execution_targets(
        &self,
        filter: ExecutionTargetFilter,
    ) -> Result<Vec<ExecutionTargetRecord>, RuntimeError> {
        Ok(self
            .inner
            .store
            .list_execution_targets(filter)
            .await?
            .into_iter()
            .map(crate::browser_use::live_target)
            .collect())
    }

    pub(crate) async fn set_target_display_name(
        &self,
        id: &str,
        owner: Option<&str>,
        browser_session: Option<&str>,
        expected: Option<&str>,
        name: &str,
    ) -> Result<bool, RuntimeError> {
        self.inner
            .store
            .set_target_display_name(id, owner, browser_session, expected, name)
            .await
    }

    pub async fn set_execution_target_status(
        &self,
        target_id: &str,
        expected_revision: u64,
        status: ExecutionTargetStatus,
    ) -> Result<ExecutionTargetMutation, RuntimeError> {
        self.inner
            .store
            .set_execution_target_status(target_id, expected_revision, status)
            .await
    }

    pub async fn authorize_execution_target(
        &self,
        authorization: NewExecutionTargetAuthorization,
    ) -> Result<ExecutionTargetAuthorizationMutation, RuntimeError> {
        self.inner
            .store
            .authorize_execution_target(authorization)
            .await
    }

    pub async fn get_execution_target_authorization(
        &self,
        authorization_id: &str,
    ) -> Result<Option<ExecutionTargetAuthorizationRecord>, RuntimeError> {
        self.inner
            .store
            .get_execution_target_authorization(authorization_id)
            .await
    }

    pub async fn list_execution_target_authorizations(
        &self,
        filter: ExecutionTargetAuthorizationFilter,
    ) -> Result<Vec<ExecutionTargetAuthorizationRecord>, RuntimeError> {
        self.inner
            .store
            .list_execution_target_authorizations(filter)
            .await
    }

    pub async fn revoke_execution_target_authorization(
        &self,
        authorization_id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ExecutionTargetAuthorizationMutation, RuntimeError> {
        self.inner
            .store
            .revoke_execution_target_authorization(authorization_id, expected_revision, reason)
            .await
    }

    pub async fn create_node_pairing_code(
        &self,
        pairing: NewNodePairingCode,
    ) -> Result<(), RuntimeError> {
        self.inner.store.create_node_pairing_code(pairing).await
    }

    pub async fn pair_execution_node(
        &self,
        request: PairExecutionNode,
    ) -> Result<ExecutionNodeRecord, RuntimeError> {
        self.inner.store.pair_execution_node(request).await
    }

    pub async fn create_execution_node_challenge(
        &self,
        challenge: NewExecutionNodeChallenge,
    ) -> Result<(), RuntimeError> {
        self.inner
            .store
            .create_execution_node_challenge(challenge)
            .await
    }

    pub async fn consume_execution_node_challenge(
        &self,
        node_id: &str,
        challenge_id: &str,
        nonce_hash: &str,
    ) -> Result<Option<ExecutionNodeRecord>, RuntimeError> {
        self.inner
            .store
            .consume_execution_node_challenge(node_id, challenge_id, nonce_hash)
            .await
    }

    pub async fn issue_execution_node_connection_token(
        &self,
        node_id: &str,
        token_hash: &str,
        expires_at: chrono::DateTime<chrono::Utc>,
    ) -> Result<Option<ExecutionNodeRecord>, RuntimeError> {
        let node = self
            .inner
            .store
            .issue_execution_node_connection_token(node_id, token_hash, expires_at)
            .await?;
        if node.is_some() {
            self.computer().relay.invalidate(node_id);
        }
        Ok(node)
    }

    pub async fn authenticate_execution_node(
        &self,
        node_id: &str,
        device_token_hash: &str,
    ) -> Result<Option<ExecutionNodeRecord>, RuntimeError> {
        self.inner
            .store
            .authenticate_execution_node(node_id, device_token_hash)
            .await
    }

    pub async fn heartbeat_execution_node(
        &self,
        node_id: &str,
        platform: Option<String>,
        capabilities: Vec<String>,
        metadata: Value,
    ) -> Result<Option<ExecutionNodeRecord>, RuntimeError> {
        self.inner
            .store
            .heartbeat_execution_node(node_id, platform, capabilities, metadata)
            .await
    }

    pub async fn get_owned_execution_node(
        &self,
        node_id: &str,
        principal_id: &str,
    ) -> Result<Option<ExecutionNodeRecord>, RuntimeError> {
        self.inner
            .store
            .get_owned_execution_node(node_id, principal_id)
            .await
    }
    pub async fn list_execution_nodes(
        &self,
        owner_principal_id: &str,
    ) -> Result<Vec<ExecutionNodeRecord>, RuntimeError> {
        self.inner
            .store
            .list_execution_nodes(owner_principal_id)
            .await
    }

    pub async fn revoke_execution_node(
        &self,
        node_id: &str,
        owner_principal_id: &str,
        expected_revision: u64,
    ) -> Result<Option<ExecutionNodeRecord>, RuntimeError> {
        let node = self
            .inner
            .store
            .revoke_execution_node(node_id, owner_principal_id, expected_revision)
            .await?;
        if node.is_some() {
            self.computer().relay.invalidate(node_id);
        }
        Ok(node)
    }

    pub async fn rotate_execution_node_key(
        &self,
        node_id: &str,
        expected_revision: u64,
        device_key_fingerprint: &str,
        device_public_key: &str,
    ) -> Result<ExecutionNodeMutation, RuntimeError> {
        let result = self
            .inner
            .store
            .rotate_execution_node_key(
                node_id,
                expected_revision,
                device_key_fingerprint,
                device_public_key,
            )
            .await?;
        if matches!(result, ExecutionNodeMutation::Updated(_)) {
            self.computer().relay.invalidate(node_id);
        }
        Ok(result)
    }

    pub async fn claim_edge_command(
        &self,
        provider_node_id: &str,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: chrono::DateTime<chrono::Utc>,
        max_in_flight: usize,
    ) -> Result<Option<EdgeCommandRecord>, RuntimeError> {
        self.inner
            .store
            .claim_edge_command(
                provider_node_id,
                worker_id,
                claim_token,
                lease_expires_at,
                max_in_flight,
            )
            .await
    }

    pub async fn wait_for_edge_command_change(&self, timeout: std::time::Duration) {
        self.inner.store.wait_for_edge_command_change(timeout).await;
    }

    pub(crate) fn subscribe_browser_edge_jobs(
        &self,
    ) -> Option<tokio::sync::broadcast::Receiver<String>> {
        self.inner.store.subscribe_browser_edge_jobs()
    }

    pub async fn get_edge_command(
        &self,
        job_id: &str,
    ) -> Result<Option<EdgeCommandRecord>, RuntimeError> {
        self.inner.store.get_edge_command(job_id).await
    }

    pub async fn heartbeat_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        lease_expires_at: chrono::DateTime<chrono::Utc>,
        side_effect_started: bool,
        progress: Option<String>,
    ) -> Result<EdgeCommandMutation, RuntimeError> {
        let mutation = self
            .inner
            .store
            .heartbeat_edge_command(
                job_id,
                expected_revision,
                claim_token,
                lease_expires_at,
                side_effect_started,
                progress,
            )
            .await?;
        // The ExecutionJob is the durable cancellation authority. Thread,
        // Objective and Session control can cancel it without going through
        // the single-Job API, and the original tool future may already have
        // been dropped. Every still-owning Edge heartbeat must observe that
        // intent, including the first heartbeat before local execution and
        // heartbeats after Runtime recovery.
        if matches!(&mutation, EdgeCommandMutation::Updated(command)
            if command.status == EdgeCommandStatus::Claimed)
            && self
                .inner
                .store
                .get_execution_job(job_id)
                .await?
                .is_some_and(|job| job.cancel_requested_at.is_some())
        {
            if let Some(current) = self.inner.store.request_edge_command_cancel(job_id).await? {
                return Ok(EdgeCommandMutation::Conflict { current });
            }
            return Ok(EdgeCommandMutation::NotFound);
        }
        Ok(mutation)
    }

    pub async fn finish_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        status: EdgeCommandStatus,
        output: Option<String>,
        error: Option<String>,
    ) -> Result<EdgeCommandMutation, RuntimeError> {
        self.inner
            .store
            .finish_edge_command(
                job_id,
                expected_revision,
                claim_token,
                status,
                output,
                error,
            )
            .await
    }

    pub async fn escalate_edge_command_approval(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        escalation: crate::execution_target::EdgeApprovalEscalation,
    ) -> Result<EdgeCommandMutation, RuntimeError> {
        self.inner
            .store
            .escalate_edge_command_approval(
                job_id,
                expected_revision,
                claim_token,
                serde_json::to_value(escalation)?,
            )
            .await
    }

    pub(crate) async fn materialize_edge_command_secrets_for_job(
        &self,
        job: &ExecutionJobRecord,
        names: &[String],
    ) -> Result<std::collections::BTreeMap<String, String>, EdgeSecretMaterializationError> {
        let thread = self
            .inner
            .store
            .get_thread(&job.thread_id)
            .await
            .map_err(EdgeSecretMaterializationError::Internal)?;
        let objective_id = match thread {
            Some(thread) => crate::orchestrator::orchestrator::active_objective_scope_id(
                Some(self.inner.store.as_ref()),
                &thread,
            )
            .await
            .map_err(EdgeSecretMaterializationError::Internal)?,
            None => None,
        };
        let secret_store = Arc::clone(&self.inner.secret_store);
        let context_id = job.context_id.clone();
        let session_id = job.session_id.clone();
        let target_id = job.target_id.clone();
        let names = names.to_vec();
        tokio::task::spawn_blocking(move || {
            let mut materialized = std::collections::BTreeMap::new();
            for name in names {
                let value = secret_store
                    .resolve(
                        &name,
                        crate::secret_store::SecretUseContext {
                            context_id: Some(&context_id),
                            session_id: Some(&session_id),
                            objective_id: objective_id.as_deref(),
                            target_id: Some(&target_id),
                        },
                    )
                    .map_err(EdgeSecretMaterializationError::Forbidden)?
                    .ok_or_else(|| {
                        EdgeSecretMaterializationError::NotFound(format!(
                            "secret_env '{name}' does not exist in the Runtime Secret Store"
                        ))
                    })?;
                materialized.insert(name, value);
            }
            Ok(materialized)
        })
        .await
        .map_err(|error| {
            EdgeSecretMaterializationError::Internal(
                format!("Secret Store blocking task terminated unexpectedly: {error}").into(),
            )
        })?
    }

    pub(crate) async fn reserve_edge_background_execution(
        &self,
        node_id: &str,
        parent_job_id: &str,
        worker_id: &str,
        claim_token: &str,
        lease_seconds: u64,
        background_source: &str,
    ) -> Result<ExecutionJobRecord, RuntimeError> {
        let parent_job = self
            .inner
            .store
            .get_execution_job(parent_job_id)
            .await?
            .ok_or_else(|| format!("Parent ExecutionJob '{parent_job_id}' does not exist"))?;
        let parent = crate::tool::ToolExecutionJobContext {
            parent_job_id: parent_job.id.clone(),
            activation_id: parent_job.activation_id.clone(),
            thread_id: parent_job.thread_id.clone(),
            agent_id: parent_job.agent_id.clone(),
            context_id: parent_job.context_id.clone(),
            session_id: parent_job.session_id.clone(),
            initiating_principal_id: parent_job.initiating_principal_id.clone(),
            target_id: parent_job.target_id.clone(),
            tool_call_id: parent_job.tool_call_id.clone(),
        };
        let (task_id, _) = self
            .inner
            .background_scheduler
            .durable_task_identity(&parent)?;
        let mut request = serde_json::Map::from_iter([
            ("kind".into(), json!("background_exec")),
            ("parent_job_id".into(), json!(parent_job.id)),
            ("task_id".into(), json!(task_id)),
            ("background_source".into(), json!(background_source)),
            ("owner_kind".into(), json!("edge_worker")),
            (
                "artifact_path".into(),
                json!(format!("edge://{node_id}/{task_id}/output")),
            ),
        ]);
        if let Some(command) = parent_job
            .request
            .get("command")
            .or_else(|| parent_job.request.get("cmd"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|cmd| !cmd.is_empty())
        {
            request.insert("command".into(), json!(command));
        }
        if let Some(cwd) = parent_job
            .request
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|dir| !dir.is_empty())
        {
            request.insert("cwd".into(), json!(cwd));
        }
        self.inner
            .background_scheduler
            .reserve_edge_execution(
                &task_id,
                &parent,
                Value::Object(request),
                worker_id,
                claim_token,
                lease_seconds,
            )
            .await
    }

    pub(crate) async fn heartbeat_edge_background_execution(
        &self,
        task_id: &str,
        expected_revision: u64,
        claim_token: &str,
        lease_seconds: u64,
        side_effect_started: bool,
        progress_ref: Option<&str>,
    ) -> Result<JobReceipt, RuntimeError> {
        self.inner
            .background_scheduler
            .heartbeat_edge_execution(
                task_id,
                expected_revision,
                claim_token,
                lease_seconds,
                side_effect_started,
                progress_ref,
            )
            .await
    }

    pub(crate) async fn cancel_edge_background_execution(
        &self,
        task_id: &str,
        expected_revision: u64,
        claim_token: &str,
        reason: &str,
    ) -> Result<JobReceipt, RuntimeError> {
        self.inner
            .background_scheduler
            .cancel_edge_execution(task_id, expected_revision, claim_token, reason)
            .await
    }

    pub(crate) async fn finish_edge_background_execution(
        &self,
        task_id: &str,
        claim_token: &str,
        exit_code: i32,
        output: &str,
        residual_note: &str,
    ) -> Result<bool, RuntimeError> {
        self.inner
            .background_scheduler
            .finish_edge_execution(task_id, claim_token, exit_code, output, residual_note)
            .await
    }

    pub async fn append_edge_command_output(
        &self,
        job_id: &str,
        claim_token: &str,
        stream: EdgeOutputStream,
        text: &str,
    ) -> Result<EdgeCommandOutputChunk, RuntimeError> {
        self.inner
            .store
            .append_edge_command_output(job_id, claim_token, stream, text)
            .await
    }

    pub async fn list_edge_command_output(
        &self,
        job_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> Result<Vec<EdgeCommandOutputChunk>, RuntimeError> {
        self.inner
            .store
            .list_edge_command_output(job_id, after_sequence, limit)
            .await
    }

    pub async fn request_edge_command_cancel(
        &self,
        job_id: &str,
    ) -> Result<Option<EdgeCommandRecord>, RuntimeError> {
        self.inner.store.request_edge_command_cancel(job_id).await
    }

    pub async fn get_execution_job(
        &self,
        job_id: &str,
    ) -> Result<Option<ExecutionJobRecord>, RuntimeError> {
        self.inner.store.get_execution_job(job_id).await
    }

    pub async fn job_metadata_page(
        &self,
        filter: ExecutionJobFilter,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::job_header::JobHeader>,
        RuntimeError,
    > {
        self.inner
            .store
            .job_metadata_page(filter, cursor, limit)
            .await
    }

    pub async fn list_execution_jobs(
        &self,
        filter: ExecutionJobFilter,
    ) -> Result<Vec<ExecutionJobRecord>, RuntimeError> {
        self.inner.store.list_execution_jobs(filter).await
    }

    pub async fn request_execution_job_cancel(
        &self,
        job_id: &str,
        expected_revision: u64,
        reason: Option<&str>,
    ) -> Result<crate::execution::JobReceipt, RuntimeError> {
        let receipt = self
            .inner
            .execution_jobs
            .request_cancel(job_id, expected_revision, reason)
            .await?;
        if matches!(
            &receipt,
            crate::execution::JobReceipt::Applied { .. }
                | crate::execution::JobReceipt::Existing { .. }
        ) {
            let _ = self.inner.store.request_edge_command_cancel(job_id).await?;
            if let Some(job) = receipt.applied_job() {
                if job.tool_name == ARTIFACT_TRANSFER_TOOL_NAME {
                    for leg in ["source", "destination"] {
                        let leg_id =
                            crate::artifact::artifact_transfer_relay_leg_job_id(&job.id, leg);
                        let _ = self
                            .inner
                            .store
                            .request_edge_command_cancel(&leg_id)
                            .await?;
                        if let Some(leg_job) = self.inner.store.get_execution_job(&leg_id).await? {
                            if !leg_job.status.is_terminal()
                                && leg_job.cancel_requested_at.is_none()
                            {
                                let _ = self
                                    .inner
                                    .execution_jobs
                                    .request_cancel(
                                        &leg_job.id,
                                        leg_job.revision,
                                        Some("parent Artifact Transfer was cancelled"),
                                    )
                                    .await?;
                            }
                        }
                    }
                }
            }
        }
        Ok(receipt)
    }

    /// Materialize one transport-neutral Artifact intent as a durable
    /// Event -> Execution Thread -> Activation -> ExecutionJob graph.
    ///
    /// Identity and both target routes are fixed before the Job is runnable.
    /// Repeating the same `(principal, session, transfer_id)` is idempotent;
    /// reusing it for different bytes or routes is rejected by the Store.
    pub async fn submit_artifact_transfer(
        &self,
        principal_id: &str,
        session_id: &str,
        request: ArtifactTransferRequest,
    ) -> Result<ArtifactTransferExecutionRecord, RuntimeError> {
        request.validate()?;
        let session = self
            .get_session(session_id)
            .await?
            .ok_or_else(|| format!("Session '{session_id}' does not exist"))?;
        if !self
            .verify_session_principal(session_id, principal_id)
            .await?
        {
            return Err(format!(
                "Principal '{principal_id}' is not a participant in Session '{session_id}'"
            )
            .into());
        }

        let identity =
            artifact_transfer_execution_identity(principal_id, session_id, &request.transfer_id);
        let arguments = execution_arguments_from_transfer_request(&request)?;
        let (source, destination) = self
            .inner
            .execution_targets
            .validate_artifact_transfer(
                &request,
                &arguments,
                Some(principal_id),
                &session.agent_id,
                &session.context_id,
                &identity.thread_id,
            )
            .await?;
        let routes = match self.inner.store.get_execution_job(&identity.job_id).await? {
            // Admission already froze this intent's routes. A registry revision
            // change must neither rebind its physical action nor break replay.
            // Live authorization above and exact Store request checks still apply.
            Some(existing) => {
                crate::execution_target::artifact_transfer_routes_from_job(&existing)?
            }
            None => crate::execution_target::ArtifactTransferRouteSnapshot {
                source: crate::execution_target::ExecutionRouteSnapshot::freeze(&source),
                destination: crate::execution_target::ExecutionRouteSnapshot::freeze(&destination),
            },
        };
        let mut job_request: Value = serde_json::from_str(&arguments)?;
        job_request
            .as_object_mut()
            .ok_or("Artifact Transfer request must be a JSON object")?
            .insert("request".to_string(), serde_json::to_value(&request)?);
        crate::execution_target::attach_artifact_transfer_routes(&mut job_request, &routes)?;

        let mut request_event = Event::new(
            identity.event_id.clone(),
            "Runtime-ArtifactTransfer".to_string(),
            "runtime_control".to_string(),
            ARTIFACT_TRANSFER_REQUEST_TOPIC.to_string(),
            serde_json::Map::from_iter([
                ("context_id".to_string(), json!(session.context_id)),
                ("session_id".to_string(), json!(session.id)),
                ("principal_id".to_string(), json!(principal_id)),
                ("thread_id".to_string(), json!(identity.thread_id)),
                ("activation_id".to_string(), json!(identity.activation_id)),
                ("job_id".to_string(), json!(identity.job_id)),
                ("tool_call_id".to_string(), json!(identity.tool_call_id)),
                ("tool_name".to_string(), json!(ARTIFACT_TRANSFER_TOOL_NAME)),
                ("transfer_id".to_string(), json!(request.transfer_id)),
                ("source".to_string(), serde_json::to_value(&request.source)?),
                (
                    "destination".to_string(),
                    serde_json::to_value(&request.destination)?,
                ),
                ("request".to_string(), serde_json::to_value(&request)?),
                ("wake_policy".to_string(), json!("none")),
            ]),
        );
        if let Some(existing) = self
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(identity.event_id.clone()),
                top_k: Some(1),
                ..Default::default()
            })
            .await?
            .into_iter()
            .next()
        {
            // Preserve the original timestamp so an idempotent API retry is
            // byte-for-byte the same immutable Event.
            request_event = existing;
        }

        let job = ExecutionJobSpec {
            activation_id: identity.activation_id.clone(),
            thread_id: identity.thread_id.clone(),
            agent_id: session.agent_id.clone(),
            context_id: session.context_id.clone(),
            session_id: session.id.clone(),
            initiating_principal_id: Some(principal_id.to_string()),
            target_id: destination.id,
            tool_call_id: identity.tool_call_id.clone(),
            tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
            request: job_request,
            // A staged transfer can be retried safely before publication. Once
            // the persisted publication boundary is crossed, restart must
            // inspect reality rather than replaying the transfer blindly.
            retry_safety: crate::memory::ExecutionRetrySafety::ReconcileRequired,
            // PermissionBroker authorizes the exact source+destination delta
            // at the physical boundary. `claim` is ownership, not approval.
            requires_approval: false,
        }
        .into_new_job()?;
        debug_assert_eq!(job.id, identity.job_id);
        let record = self
            .inner
            .store
            .ensure_artifact_transfer_execution(NewArtifactTransferExecution {
                request_event: request_event.clone(),
                thread: NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: identity.thread_id.clone(),
                    agent_id: session.agent_id.clone(),
                    context_id: session.context_id.clone(),
                    session_id: session.id.clone(),
                    initiating_principal_id: Some(principal_id.to_string()),
                    root_turn_id: identity.event_id.clone(),
                    kind: ThreadKind::Execution,
                    executor_kind: ARTIFACT_TRANSFER_EXECUTOR_KIND.to_string(),
                    executor_id: Some(identity.job_id.clone()),
                    target_id: Some(request.destination.target_id.clone()),
                    supervision: ThreadSupervision::runtime("artifact-transfer-ingress"),
                },
                activation: NewThreadActivation {
                    id: identity.activation_id,
                    agent_id: session.agent_id,
                    context_id: session.context_id,
                    session_id: session.id,
                    initiating_principal_id: Some(principal_id.to_string()),
                    trigger_event_id: identity.event_id.clone(),
                    trigger_sequence: 0,
                    trigger_kind: ARTIFACT_TRANSFER_REQUEST_TOPIC.to_string(),
                    parent_activation_id: None,
                    root_turn_id: identity.event_id,
                },
                job,
            })
            .await?;
        self.inner.bus.dispatch_persisted(request_event).await?;
        self.spawn_artifact_transfer_job(record.job.id.clone());
        Ok(record)
    }

    pub(in crate::runtime) fn spawn_artifact_transfer_job(&self, job_id: String) {
        let runtime = self.clone();
        tokio::spawn(async move {
            if let Err(error) = runtime.run_artifact_transfer_job(&job_id).await {
                tracing::error!(event_code = "runtime.artifact_transfer.worker_failed", job_id, %error, "Artifact Transfer worker failed");
            }
        });
    }

    // The transition command keeps every fenced lifecycle coordinate explicit at the Kernel edge.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::runtime) async fn transition_thread_activation(
        &self,
        activation: &crate::memory::ThreadActivationRecord,
        status: ThreadActivationStatus,
        claimed_by: Option<String>,
        lease_expires_at: Option<chrono::DateTime<chrono::Utc>>,
        context_snapshot_version: Option<u64>,
        causation_id: &str,
        actor: &str,
    ) -> Result<crate::memory::ThreadActivationMutation, RuntimeError> {
        match self
            .inner
            .scheduler_kernel
            .execute(
                crate::controllers::DialogueController::transition_activation(
                    activation,
                    status,
                    claimed_by,
                    lease_expires_at,
                    context_snapshot_version,
                    causation_id,
                    actor,
                ),
            )
            .await?
        {
            crate::scheduler::KernelResult::ActivationTransitioned(mutation) => Ok(mutation),
            _ => Err("Scheduler Kernel returned an invalid Activation transition result".into()),
        }
    }

    pub(in crate::runtime) async fn run_artifact_transfer_job(
        &self,
        job_id: &str,
    ) -> Result<(), RuntimeError> {
        let Some(initial_job) = self.inner.store.get_execution_job(job_id).await? else {
            return Ok(());
        };
        if initial_job.status.is_terminal() || initial_job.status != ExecutionJobStatus::Queued {
            return Ok(());
        }
        let Some(initial_activation) = self
            .inner
            .store
            .get_thread_activation(&initial_job.activation_id)
            .await?
        else {
            return Err(
                format!("Artifact Transfer Job '{job_id}' is missing an Activation").into(),
            );
        };
        if initial_activation.status == ThreadActivationStatus::Queued {
            match self
                .transition_thread_activation(
                    &initial_activation,
                    ThreadActivationStatus::Running,
                    Some("morphz-artifact-transfer".to_string()),
                    Some(
                        chrono::Utc::now()
                            + chrono::Duration::seconds(ARTIFACT_TRANSFER_WORKER_LEASE_SECS),
                    ),
                    None,
                    job_id,
                    "ArtifactTransfer",
                )
                .await?
            {
                crate::memory::ThreadActivationMutation::Updated(_) => {}
                crate::memory::ThreadActivationMutation::Conflict { current }
                    if current.status == ThreadActivationStatus::Running => {}
                crate::memory::ThreadActivationMutation::Conflict { .. }
                | crate::memory::ThreadActivationMutation::NotFound => return Ok(()),
            }
        }

        let claim_token = format!(
            "artifact-claim:{}:{}:{}",
            self.inner.runtime_instance_id,
            job_id,
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let mut job = match self
            .inner
            .execution_jobs
            .claim(
                job_id,
                initial_job.revision,
                JobClaim {
                    worker_id: "morphz-artifact-transfer",
                    claim_token: &claim_token,
                    lease_expires_at: chrono::Utc::now()
                        + chrono::Duration::seconds(ARTIFACT_TRANSFER_WORKER_LEASE_SECS),
                    approval_ref: None,
                },
            )
            .await?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => job,
            JobReceipt::Conflict { .. }
            | JobReceipt::Rejected { .. }
            | JobReceipt::NotFound { .. } => return Ok(()),
        };
        job = match self
            .inner
            .execution_jobs
            .heartbeat(
                job_id,
                job.revision,
                JobHeartbeat {
                    claim_token: &claim_token,
                    lease_expires_at: chrono::Utc::now()
                        + chrono::Duration::seconds(ARTIFACT_TRANSFER_WORKER_LEASE_SECS),
                    // Artifact publication is reconciled by content digest
                    // and deterministic Job identity.  Do not mark the whole
                    // transport as an unknown side-effect boundary before it
                    // even starts; doing so would make a process crash turn an
                    // otherwise resumable transfer into `lost`.
                    side_effect_started_at: None,
                    progress_ref: Some("artifact_transfer_started"),
                },
            )
            .await?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => job,
            JobReceipt::Conflict { current, .. } => current,
            JobReceipt::Rejected { reason, .. } => return Err(reason.into()),
            JobReceipt::NotFound { .. } => return Ok(()),
        };

        let request: ArtifactTransferRequest = serde_json::from_value(
            job.request
                .get("request")
                .cloned()
                .unwrap_or_else(|| job.request.clone()),
        )
        .or_else(|_| {
            crate::artifact::transfer_request_from_tool_arguments(
                &serde_json::to_string(&job.request)?,
                format!("transfer:{}", job.id),
            )
        })?;
        let arguments = execution_arguments_from_transfer_request(&request)?;
        let tool = self
            .inner
            .registry
            .get(ARTIFACT_TRANSFER_TOOL_NAME)
            .ok_or("Runtime has not registered a transfer tool")?;
        let tool_context = crate::tool::ToolExecutionJobContext {
            parent_job_id: job.id.clone(),
            activation_id: job.activation_id.clone(),
            thread_id: job.thread_id.clone(),
            agent_id: job.agent_id.clone(),
            context_id: job.context_id.clone(),
            session_id: job.session_id.clone(),
            initiating_principal_id: job.initiating_principal_id.clone(),
            target_id: job.target_id.clone(),
            tool_call_id: job.tool_call_id.clone(),
        };
        let result = {
            let (progress_tx, mut progress_rx) = tokio::sync::mpsc::unbounded_channel();
            let (side_effect_tx, mut side_effect_rx) = tokio::sync::mpsc::unbounded_channel();
            // The physical executor must observe one immutable claim snapshot. The
            // control loop below advances the durable Job revision at heartbeats
            // and at the publication boundary, so borrowing that mutable control
            // copy for the lifetime of the executor would conflate two roles.
            let execution_job = job.clone();
            let execution_principal_id = job.initiating_principal_id.clone();
            let execution_activation_id = job.activation_id.clone();
            let execution_context_id = job.context_id.clone();
            let execution_session_id = job.session_id.clone();
            let request_permission_mode = crate::permission::RequestPermissions::for_execution(
                &self.inner.context_engine,
                &job.activation_id,
                &job.agent_id,
                &job.context_id,
                &job.session_id,
                job.initiating_principal_id.as_deref(),
            )
            .await?
            .and_then(|permissions| permissions.mode);
            let dispatcher = Arc::clone(&self.inner.execution_targets);
            // Physical work can hold a Store mutex while awaiting authority.
            // Polling it inline in the control select would suspend that work
            // whenever a heartbeat/progress branch awaits the same Store.
            // JoinSet keeps it independently driven and aborts it on every
            // early return; shutdown below also waits for cancellation before
            // publishing the durable terminal result.
            let mut execution = tokio::task::JoinSet::new();
            execution.spawn(async move {
                let execute = dispatcher.execute(&execution_job, tool, &arguments);
                crate::permission::CURRENT_REQUEST_PERMISSION_MODE
                    .scope(
                        (execution_session_id.clone(), request_permission_mode),
                        crate::artifact::CURRENT_ARTIFACT_TRANSFER_SIDE_EFFECT.scope(
                            side_effect_tx,
                            CURRENT_ARTIFACT_TRANSFER_PROGRESS.scope(
                                progress_tx,
                                crate::tool::CURRENT_EXECUTION_JOB.scope(
                                    Some(tool_context),
                                    async {
                                        crate::tool::CURRENT_PRINCIPAL_ID
                                            .scope(execution_principal_id, async {
                                                crate::tool::CURRENT_ATTEMPT_ID
                                                    .scope(execution_activation_id, async {
                                                        crate::tool::CURRENT_CONTEXT_ID
                                                            .scope(execution_context_id, async {
                                                                crate::tool::CURRENT_SESSION_ID
                                                                    .scope(
                                                                        execution_session_id,
                                                                        execute,
                                                                    )
                                                                    .await
                                                            })
                                                            .await
                                                    })
                                                    .await
                                            })
                                            .await
                                    },
                                ),
                            ),
                        ),
                    )
                    .await
            });
            let mut control_tick = tokio::time::interval(std::time::Duration::from_secs(1));
            control_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let progress_started = std::time::Instant::now();
            let mut latest_progress: Option<ArtifactTransferProgress> = None;
            let mut persisted_progress: Option<ArtifactTransferProgress> = None;
            let mut progress_open = true;
            let mut side_effect_open = true;
            let result = loop {
                tokio::select! {
                    result = execution.join_next() => {
                        while let Ok(progress) = progress_rx.try_recv() {
                            latest_progress = Some(progress);
                        }
                        if latest_progress != persisted_progress {
                            if let Some(progress) = latest_progress.clone() {
                                if let Err(error) = self.persist_artifact_transfer_progress(&job, &request, &progress).await {
                                    tracing::warn!(event_code = "runtime.artifact_transfer.final_progress_persist_failed", job_id = %job.id, %error, "Failed to persist final Artifact Transfer progress");
                                }
                            }
                        }
                        break match result {
                            Some(Ok(result)) => result,
                            Some(Err(error)) => Err(format!("Artifact Transfer executor task failed: {error}").into()),
                            None => Err("Artifact Transfer executor task disappeared".into()),
                        };
                    },
                    progress = progress_rx.recv(), if progress_open => {
                        match progress {
                            Some(progress) => latest_progress = Some(progress),
                            None => progress_open = false,
                        }
                    }
                    side_effect = side_effect_rx.recv(), if side_effect_open => {
                        let Some(acknowledge) = side_effect else {
                            side_effect_open = false;
                            continue;
                        };
                        let Some(current) = self.inner.store.get_execution_job(job_id).await? else {
                            break Err(
                                "Artifact Transfer Job disappeared before its publication boundary"
                                    .into(),
                            );
                        };
                        match self.inner.execution_jobs.heartbeat(
                            job_id,
                            current.revision,
                            JobHeartbeat {
                                claim_token: &claim_token,
                                lease_expires_at: chrono::Utc::now()
                                    + chrono::Duration::seconds(ARTIFACT_TRANSFER_WORKER_LEASE_SECS),
                                side_effect_started_at: Some(chrono::Utc::now()),
                                progress_ref: Some("artifact_transfer_publishing"),
                            },
                        ).await? {
                            JobReceipt::Applied { job: updated, .. }
                            | JobReceipt::Existing { job: updated, .. } => job = updated,
                            JobReceipt::Conflict { current, .. }
                                if current.side_effect_started_at.is_some() => job = current,
                            JobReceipt::Conflict { current, .. } => {
                                break Err(format!(
                                    "Artifact Transfer publication boundary revision conflict (current r{} / {})",
                                    current.revision,
                                    current.status.as_str()
                                ).into());
                            }
                            JobReceipt::Rejected { reason, .. } => break Err(reason.into()),
                            JobReceipt::NotFound { .. } => {
                                break Err(
                                    "Artifact Transfer Job disappeared before its publication boundary"
                                        .into(),
                                );
                            }
                        }
                        let _ = acknowledge.send(());
                    }
                    _ = control_tick.tick() => {
                        let Some(current) = self.inner.store.get_execution_job(job_id).await? else {
                            break Err("Artifact Transfer Job disappeared during execution".into());
                        };
                        if current.cancel_requested_at.is_some() {
                            let _ = self.inner.store.request_edge_command_cancel(job_id).await;
                            for leg in ["source", "destination"] {
                                let child_id = crate::artifact::artifact_transfer_relay_leg_job_id(job_id, leg);
                                let _ = self.inner.store.request_edge_command_cancel(&child_id).await;
                            }
                            // shutdown below drops physical streams and managed
                            // SSH children (`kill_on_drop`) before terminal CAS.
                            break Err(crate::artifact::ArtifactTransferCancelled.into());
                        }
                        let progress_ref = latest_progress.as_ref().map(|progress| {
                            let elapsed = progress_started.elapsed().as_secs_f64().max(0.001);
                            serde_json::to_string(&json!({
                                "kind": "artifact_transfer",
                                "phase": progress.phase,
                                "bytes_transferred": progress.bytes_transferred,
                                "total_bytes": progress.total_bytes,
                                "current_entry": progress.current_entry,
                                "throughput_bytes_per_second":
                                    (progress.bytes_transferred as f64 / elapsed).round() as u64,
                            }))
                            .unwrap_or_else(|_| "artifact_transfer_running".to_string())
                        }).unwrap_or_else(|| "artifact_transfer_running".to_string());
                        let heartbeat = self.inner.execution_jobs.heartbeat(
                            job_id,
                            current.revision,
                            JobHeartbeat {
                                claim_token: &claim_token,
                                lease_expires_at: chrono::Utc::now()
                                    + chrono::Duration::seconds(ARTIFACT_TRANSFER_WORKER_LEASE_SECS),
                                side_effect_started_at: None,
                                progress_ref: Some(&progress_ref),
                            },
                        ).await;
                        let _ = heartbeat;
                        if latest_progress != persisted_progress {
                            if let Some(progress) = latest_progress.clone() {
                                if let Err(error) = self.persist_artifact_transfer_progress(&job, &request, &progress).await {
                                    tracing::warn!(event_code = "runtime.artifact_transfer.progress_persist_failed", job_id = %job.id, %error, "Failed to persist Artifact Transfer progress");
                                } else {
                                    persisted_progress = latest_progress.clone();
                                }
                            }
                        }
                    }
                }
            };
            execution.shutdown().await;
            result
        };

        let (status, text, error) = match result {
            Ok(result) => ("success", result.text, None),
            Err(error) => {
                let cancelled = crate::artifact::is_artifact_transfer_cancelled(error.as_ref());
                let message = error.to_string();
                if cancelled {
                    (
                        "cancelled",
                        format!("Artifact Transfer was cancelled: {message}"),
                        Some(message),
                    )
                } else {
                    (
                        "failed",
                        format!("Artifact Transfer execution failed: {message}"),
                        Some(message),
                    )
                }
            }
        };
        // A cancellation request increments the durable revision while the
        // physical executor is running. Refresh before the terminal CAS so
        // the worker never strands the Job by finishing with its stale claim
        // revision.
        if let Some(current) = self.inner.store.get_execution_job(job_id).await? {
            job = current;
        }
        let result_event_id = format!("output_{}", job.id);
        let mut payload = serde_json::Map::from_iter([
            ("context_id".to_string(), json!(job.context_id)),
            ("session_id".to_string(), json!(job.session_id)),
            ("thread_id".to_string(), json!(job.thread_id)),
            ("activation_id".to_string(), json!(job.activation_id)),
            ("tool_call_id".to_string(), json!(job.tool_call_id)),
            ("tool_name".to_string(), json!(job.tool_name)),
            ("target_id".to_string(), json!(job.target_id)),
            ("job_id".to_string(), json!(job.id)),
            ("transfer_id".to_string(), json!(request.transfer_id)),
            ("source".to_string(), json!(request.source)),
            ("destination".to_string(), json!(request.destination)),
            ("tool_status".to_string(), json!(status)),
            ("text".to_string(), json!(text)),
            ("wake_policy".to_string(), json!("none")),
        ]);
        if let Some(principal_id) = &job.initiating_principal_id {
            payload.insert("principal_id".to_string(), json!(principal_id));
        }
        let result_topic = match status {
            "success" => ARTIFACT_TRANSFER_COMPLETED_TOPIC,
            "cancelled" => ARTIFACT_TRANSFER_CANCELLED_TOPIC,
            _ => ARTIFACT_TRANSFER_FAILED_TOPIC,
        };
        let result_event = Event::new(
            result_event_id.clone(),
            "Runtime-ArtifactTransfer".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            result_topic.to_string(),
            payload,
        );
        let outcome = match (status, error) {
            ("cancelled", reason) => JobOutcome::Cancelled {
                result_event_id: Some(result_event_id.clone()),
                result_refs: vec![request.transfer_id.clone()],
                reason,
                exit_code: None,
            },
            (_, Some(error)) => JobOutcome::Failed {
                result_event_id: Some(result_event_id.clone()),
                result_refs: vec![request.transfer_id.clone()],
                error,
                exit_code: None,
            },
            _ => JobOutcome::Succeeded {
                result_event_id: Some(result_event_id.clone()),
                result_refs: vec![request.transfer_id.clone()],
                exit_code: Some(0),
            },
        };
        let terminal_status = match status {
            "success" => ThreadActivationStatus::Succeeded,
            "cancelled" => ThreadActivationStatus::Cancelled,
            _ => ThreadActivationStatus::Failed,
        };
        let terminal_lifecycle = match status {
            "success" => ThreadLifecycle::Completed,
            "cancelled" => ThreadLifecycle::Cancelled,
            _ => ThreadLifecycle::Failed,
        };
        match self
            .inner
            .execution_jobs
            .finish_with_event(
                job_id,
                job.revision,
                Some(&claim_token),
                outcome,
                &result_event,
                false,
            )
            .await?
        {
            JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {}
            JobReceipt::Conflict { current, .. } if current.status.is_terminal() => {}
            JobReceipt::Conflict { current, .. } => {
                return Err(format!(
                "Artifact Transfer Job '{}' terminal commit revision conflict (current r{} / {})",
                current.id,
                current.revision,
                current.status.as_str()
            )
                .into())
            }
            JobReceipt::Rejected { reason, .. } => return Err(reason.into()),
            JobReceipt::NotFound { .. } => {
                return Err("Artifact Transfer Job disappeared".into());
            }
        }
        self.inner.bus.dispatch_persisted(result_event).await?;
        self.close_artifact_transfer_scheduler_projection(
            &job,
            terminal_status,
            terminal_lifecycle,
            &text,
            &result_event_id,
        )
        .await;
        Ok(())
    }

    pub(in crate::runtime) async fn persist_artifact_transfer_progress(
        &self,
        job: &ExecutionJobRecord,
        request: &ArtifactTransferRequest,
        progress: &ArtifactTransferProgress,
    ) -> Result<(), RuntimeError> {
        let event_id = format!(
            "artifact_transfer_progress_{}_{}",
            job.id,
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        );
        self.inner
            .store
            .append(Event::new(
                event_id,
                "Runtime-ArtifactTransfer".to_string(),
                "artifact_transfer_progress".to_string(),
                ARTIFACT_TRANSFER_PROGRESS_TOPIC.to_string(),
                serde_json::Map::from_iter([
                    ("context_id".to_string(), json!(job.context_id)),
                    ("session_id".to_string(), json!(job.session_id)),
                    ("thread_id".to_string(), json!(job.thread_id)),
                    ("activation_id".to_string(), json!(job.activation_id)),
                    ("job_id".to_string(), json!(job.id)),
                    ("transfer_id".to_string(), json!(request.transfer_id)),
                    ("progress".to_string(), json!(progress)),
                    ("wake_policy".to_string(), json!("none")),
                ]),
            ))
            .await?;
        Ok(())
    }

    pub(in crate::runtime) async fn close_artifact_transfer_scheduler_projection(
        &self,
        job: &ExecutionJobRecord,
        activation_status: ThreadActivationStatus,
        lifecycle: ThreadLifecycle,
        result_text: &str,
        result_event_id: &str,
    ) {
        if let Ok(Some(activation)) = self
            .inner
            .store
            .get_thread_activation(&job.activation_id)
            .await
        {
            if let Err(error) = self
                .transition_thread_activation(
                    &activation,
                    activation_status,
                    None,
                    None,
                    activation.context_snapshot_version,
                    result_event_id,
                    "ArtifactTransfer",
                )
                .await
            {
                tracing::warn!(event_code = "runtime.artifact_transfer.activation_projection_finalize_failed", job_id = %job.id, %error, "Failed to finalize the Artifact Transfer Activation projection");
            }
        }
        if let Ok(Some(thread)) = self.inner.store.get_thread(&job.thread_id).await {
            if let Err(error) = self
                .inner
                .store
                .update_thread(
                    &thread.id,
                    thread.revision,
                    None,
                    Some(lifecycle),
                    Some(result_text),
                    Some(result_event_id),
                    None,
                    None,
                )
                .await
            {
                tracing::warn!(event_code = "runtime.artifact_transfer.thread_projection_finalize_failed", job_id = %job.id, %error, "Failed to finalize the Artifact Transfer Thread projection");
            }
        }
    }

    pub(in crate::runtime) async fn reconcile_artifact_transfer_scheduler_projections(
        &self,
    ) -> Result<usize, RuntimeError> {
        let mut repaired = 0usize;
        for source in [
            crate::memory::TransferProjectionSource::OpenThreads,
            crate::memory::TransferProjectionSource::LiveActivations,
        ] {
            let mut cursor = String::new();
            loop {
                let mut page = self
                    .inner
                    .store
                    .read_transfer_projection_recovery_page(source, &cursor, 200)
                    .await?;
                let has_more = page.len() > 200;
                page.truncate(200);
                if let Some(last) = page.last() {
                    cursor = last.cursor_id.clone();
                }
                let mut seen = HashSet::new();
                for candidate in page {
                    let job_id=candidate.job_id.ok_or_else(||format!("Artifact Transfer Thread '{}' for '{}' is missing its Execution Job identity",candidate.thread_id,candidate.cursor_id))?;
                    if seen.insert(job_id.clone())
                        && self
                            .reconcile_artifact_transfer_job_projection(&job_id)
                            .await?
                    {
                        repaired = repaired.saturating_add(1);
                    }
                }
                if !has_more {
                    break;
                }
            }
        }
        if repaired > 0 {
            tracing::info!(repaired,event_code="runtime.artifact_transfer.scheduler_projection_recovered","Recovered terminal Artifact Transfer scheduler projections from durable Job results");
        }
        Ok(repaired)
    }
    pub(in crate::runtime) async fn reconcile_artifact_transfer_job_projection(
        &self,
        job_id: &str,
    ) -> Result<bool, RuntimeError> {
        let job = self
            .inner
            .store
            .get_execution_job(job_id)
            .await?
            .ok_or_else(|| {
                format!("Artifact Transfer scheduler projection references missing Job '{job_id}'")
            })?;
        if job.tool_name != ARTIFACT_TRANSFER_TOOL_NAME {
            return Err(format!(
                "Artifact Transfer scheduler projection references Job '{}' with tool '{}'",
                job.id, job.tool_name
            )
            .into());
        }
        if !job.status.is_terminal() {
            return Ok(false);
        }
        let activation_open = self
            .inner
            .store
            .get_thread_activation(&job.activation_id)
            .await?
            .is_some_and(|activation| !activation.status.is_terminal());
        let thread_open = self
            .inner
            .store
            .get_thread(&job.thread_id)
            .await?
            .is_some_and(|thread| !thread.lifecycle.is_terminal());
        if !activation_open && !thread_open {
            return Ok(false);
        }
        let result_event_id = job.result_event_id.as_deref().ok_or_else(|| {
            format!(
                "terminal Artifact Transfer Job '{}' is missing result_event_id",
                job.id
            )
        })?;
        let result = self
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(result_event_id.to_string()),
                context_id: Some(job.context_id.clone()),
                top_k: Some(1),
                ..Default::default()
            })
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                format!(
                    "result Event '{}' for terminal Artifact Transfer Job '{}' does not exist",
                    result_event_id, job.id
                )
            })?;
        let text = result
            .payload
            .get("text")
            .and_then(serde_json::Value::as_str)
            .or(job.error.as_deref())
            .unwrap_or("Artifact Transfer is terminal")
            .to_string();
        let (activation_status, lifecycle) = match job.status {
            ExecutionJobStatus::Succeeded => (
                ThreadActivationStatus::Succeeded,
                ThreadLifecycle::Completed,
            ),
            ExecutionJobStatus::Cancelled => (
                ThreadActivationStatus::Cancelled,
                ThreadLifecycle::Cancelled,
            ),
            ExecutionJobStatus::Failed | ExecutionJobStatus::Lost => {
                (ThreadActivationStatus::Failed, ThreadLifecycle::Failed)
            }
            _ => return Ok(false),
        };
        self.close_artifact_transfer_scheduler_projection(
            &job,
            activation_status,
            lifecycle,
            &text,
            result_event_id,
        )
        .await;
        Ok(true)
    }

    pub async fn get_owned_capability_lease(
        &self,
        lease_id: &str,
        principal_id: &str,
    ) -> Result<Option<CapabilityLeaseRecord>, RuntimeError> {
        self.inner
            .store
            .get_owned_capability_lease(lease_id, principal_id)
            .await
    }
    pub async fn list_capability_leases(
        &self,
        filter: CapabilityLeaseFilter,
    ) -> Result<Vec<CapabilityLeaseRecord>, RuntimeError> {
        self.inner.store.list_capability_leases(filter).await
    }

    pub async fn revoke_capability_lease(
        &self,
        lease_id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<CapabilityLeaseMutation, RuntimeError> {
        self.inner
            .store
            .revoke_capability_lease(lease_id, expected_revision, reason)
            .await
    }

    pub async fn restrict_capability_lease(
        &self,
        lease_id: &str,
        expected_revision: u64,
        restriction: CapabilityLeaseRestriction,
    ) -> Result<CapabilityLeaseMutation, RuntimeError> {
        self.inner
            .store
            .restrict_capability_lease(lease_id, expected_revision, restriction)
            .await
    }
}
