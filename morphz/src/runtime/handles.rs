use super::*;

#[derive(Clone)]
pub struct SessionHandle {
    pub(in crate::runtime) runtime: MorphzRuntime,
    pub(in crate::runtime) id: String,
}

impl SessionHandle {
    /// Explicit snapshot of this Session, with no new user input or activation.
    pub async fn capture_context(&self) -> Result<CognitiveSnapshotRef, RuntimeError> {
        self.capture_context_as_principal(&self.runtime.identity().principal_id)
            .await
    }
    pub async fn capture_context_as_principal(
        &self,
        principal: &str,
    ) -> Result<CognitiveSnapshotRef, RuntimeError> {
        let owner = self.snapshot_owner(principal).await?;
        self.snapshot_versions()?
            .capture_snapshot(&owner, None, None)
            .await
    }
    /// Newest first, identifiers only. A directory entry is not proof of replayability.
    pub async fn evaluations_as_principal(
        &self,
        principal: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<SnapshotPage, RuntimeError> {
        self.snapshot_versions()?
            .evaluations(&self.snapshot_owner(principal).await?, cursor, limit)
            .await
    }
    /// Freeze the version immediately before admission, keeping the input separate.
    pub async fn capture_before_input_as_principal(
        &self,
        principal: &str,
        input_event_id: &str,
    ) -> Result<CognitiveSnapshotRef, RuntimeError> {
        self.snapshot_versions()?
            .capture_before_input(&self.snapshot_owner(principal).await?, input_event_id, None)
            .await
    }
    /// Freeze this exact historical physical call, never a nearby input or the live view.
    pub async fn capture_before_evaluation_as_principal(
        &self,
        principal: &str,
        call_event_id: &str,
    ) -> Result<CognitiveSnapshotRef, RuntimeError> {
        self.snapshot_versions()?
            .capture_before_evaluation(&self.snapshot_owner(principal).await?, call_event_id, None)
            .await
    }
    pub async fn historical_fork_result_as_principal(
        &self,
        principal: &str,
        delegation_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<SnapshotPage, RuntimeError> {
        self.snapshot_versions()?
            .historical_result(
                &self.snapshot_owner(principal).await?,
                delegation_id,
                cursor,
                limit,
            )
            .await
    }
    fn snapshot_versions(&self) -> Result<&Versions, RuntimeError> {
        self.runtime
            .inner
            .versions
            .as_deref()
            .ok_or_else(|| "cognitive versions disabled".into())
    }
    async fn snapshot_owner(
        &self,
        principal: &str,
    ) -> Result<crate::orchestrator::context::cognitive_version::snapshot::Owner, RuntimeError>
    {
        let s = crate::sdk::MorphzSdk::new(self.runtime.clone())
            .authorize_session(principal, &self.id)
            .await?;
        Ok(
            crate::orchestrator::context::cognitive_version::snapshot::Owner::for_session(
                &s, principal,
            ),
        )
    }
    pub async fn list_snapshot_as_principal(
        &self,
        principal: &str,
        id: &str,
        collection: SnapshotCollection,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<SnapshotPage, RuntimeError> {
        self.snapshot_versions()?
            .list_snapshot(
                &self.snapshot_owner(principal).await?,
                id,
                collection,
                cursor,
                limit,
            )
            .await
    }
    pub async fn fork_audit_as_principal(
        &self,
        principal: &str,
        delegation_id: &str,
        collection: ForkAuditCollection,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<SnapshotPage, RuntimeError> {
        self.snapshot_versions()?
            .audit(
                &self.snapshot_owner(principal).await?,
                delegation_id,
                collection,
                cursor,
                limit,
            )
            .await
    }
    pub async fn release_snapshot_as_principal(
        &self,
        principal: &str,
        id: &str,
    ) -> Result<bool, RuntimeError> {
        self.snapshot_versions()?
            .release_snapshot(&self.snapshot_owner(principal).await?, id)
            .await
    }

    /// Start a new line at the state before a particular accepted input.
    /// No input is resubmitted. Retry with the same command ID after an unknown outcome.
    pub async fn cognitive_rewind(
        &self,
        client: &str,
        event: &str,
        command: &str,
    ) -> Result<CognitiveRewindReceipt, RuntimeError> {
        self.cognitive_rewind_as_principal(
            &self.runtime.identity().principal_id,
            client,
            event,
            command,
        )
        .await
    }

    /// Only trusted hosts may supply the authenticated principal.
    pub async fn cognitive_rewind_as_principal(
        &self,
        principal: &str,
        client: &str,
        event: &str,
        command: &str,
    ) -> Result<CognitiveRewindReceipt, RuntimeError> {
        self.cognitive_rewind_with_options_as_principal(
            principal,
            client,
            event,
            command,
            crate::runtime::RewindOptions::default(),
        )
        .await
    }

    pub async fn cognitive_rewind_with_options_as_principal(
        &self,
        principal: &str,
        client: &str,
        event: &str,
        command: &str,
        options: crate::runtime::RewindOptions,
    ) -> Result<CognitiveRewindReceipt, RuntimeError> {
        let versions = self
            .runtime
            .inner
            .versions
            .as_ref()
            .ok_or("cognitive versions disabled")?;
        let session = crate::sdk::MorphzSdk::new(self.runtime.clone())
            .authorize_session(principal, &self.id)
            .await?;
        let receipt = versions
            .rewind_with_options(
                &session,
                principal,
                client,
                event,
                command,
                &options,
                &self.runtime.inner.context_engine,
            )
            .await?;
        let inner = &self.runtime.inner;
        // Unlike a normal blank Session, a rewind persists explicit presets.
        // Install them before publishing the new route. A retry must not
        // overwrite a policy the owner changed after the first commit.
        if !receipt.duplicate {
            inner
                .permissions
                .set_session_agent(&receipt.session_id, &inner.identity.agent_id);
            inner.permissions.set_session_permission_mode(
                &receipt.session_id,
                Some(crate::permission::PermissionMode::RequestApproval),
            );
            inner
                .permissions
                .set_session_sandbox_mode(&receipt.session_id, Some(SandboxMode::WorkspaceWrite));
        }
        inner
            .orchestrator
            .register_session_context(&receipt.session_id, &receipt.context_id);
        if !receipt.duplicate {
            inner.store.committed_event_hint();
        }
        Ok(receipt)
    }

    pub async fn list_cognitive_versions_as_principal(
        &self,
        principal: &str,
        before: Option<(&str, &str)>,
        limit: usize,
    ) -> Result<crate::runtime::CognitiveVersionPage, RuntimeError> {
        let versions = self
            .runtime
            .inner
            .versions
            .as_ref()
            .ok_or("cognitive versions disabled")?;
        crate::sdk::MorphzSdk::new(self.runtime.clone())
            .authorize_session(principal, &self.id)
            .await?;
        versions
            .list_points(&self.id, principal, before, limit)
            .await
    }

    pub async fn inspect_cognitive_version_as_principal(
        &self,
        principal: &str,
        client: &str,
        event: &str,
    ) -> Result<crate::runtime::CognitiveVersionSummary, RuntimeError> {
        let versions = self
            .runtime
            .inner
            .versions
            .as_ref()
            .ok_or("cognitive versions disabled")?;
        crate::sdk::MorphzSdk::new(self.runtime.clone())
            .authorize_session(principal, &self.id)
            .await?;
        versions
            .inspect_point(&self.id, principal, client, event)
            .await
    }

    /// Verify the exact pre-input state for an existing receipt. This never
    /// replays a message or substitutes another point when one is absent.
    pub async fn cognitive_version(
        &self,
        client_message_id: &str,
        event_id: &str,
    ) -> Result<CognitiveVersion, RuntimeError> {
        self.cognitive_version_as_principal(
            &self.runtime.identity().principal_id,
            client_message_id,
            event_id,
        )
        .await
    }
    /// The host supplies its authenticated principal, not a model argument.
    pub async fn cognitive_version_as_principal(
        &self,
        principal: &str,
        client: &str,
        event: &str,
    ) -> Result<CognitiveVersion, RuntimeError> {
        let versions = self
            .runtime
            .inner
            .versions
            .as_ref()
            .ok_or("cognitive versions disabled")?;
        crate::sdk::MorphzSdk::new(self.runtime.clone())
            .authorize_session(principal, &self.id)
            .await?;
        versions.open(&self.id, principal, client, event).await
    }

    /// Accept a typed message through the existing atomic Event/Signal ingress.
    /// Retry lookup precedes registry/default resolution; the winning Event owns
    /// the exact contract even when a concurrent retry used a newer registry.
    pub async fn send_io_as_principal(
        &self,
        request: crate::session_io::Request,
        principal_id: &str,
    ) -> crate::session_io::IoResult<Event> {
        use crate::session_io::{AcceptedInput, IoError};
        let sdk = crate::sdk::MorphzSdk::new(self.runtime.clone());
        sdk.authorize_session(principal_id, &self.id)
            .await
            .map_err(|_| {
                IoError::new("forbidden", "Session is not accessible to this Principal")
            })?;
        let existing = self
            .runtime
            .inner
            .store
            .message_event_id(&self.id, &request.client_message_id)
            .await
            .map_err(|_| IoError::new("unavailable", "Cannot read message acceptance state"))?;
        if let Some(id) = existing {
            let event = self.io_input_event(&id).await?;
            let previous: AcceptedInput = event
                .payload
                .get("session_io")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok())
                .ok_or_else(|| {
                    IoError::new(
                        "idempotency_conflict",
                        "This ID belongs to another input protocol",
                    )
                })?;
            if previous.request_fingerprint != request.fingerprint(principal_id) {
                return Err(IoError::new(
                    "idempotency_conflict",
                    "This ID is already bound to different input",
                ));
            }
            return Ok(event);
        }
        let mut accepted = self.runtime.inner.session_io.bind(request, principal_id)?;
        let resource_paths = accepted
            .binding
            .input
            .definition
            .as_ref()
            .map(|definition| definition.resource_paths.as_slice())
            .unwrap_or_default();
        let inputs = crate::session_io::resources::declared_inputs(
            &accepted.request.message,
            resource_paths,
        )?;
        let resource_ids = &inputs.resources;
        let mut attachments = Vec::new();
        let mut resource_usage = crate::model_input::ModelInputUsage::default();
        for id in resource_ids {
            let (metadata, attachment) =
                crate::session_io::resources::read(&self.runtime, principal_id, &self.id, id)
                    .await?;
            resource_usage
                .add(attachment.data.len())
                .map_err(|_| IoError::new("message_limit_exceeded", "Resource size overflow"))?;
            crate::model_input::validate_model_input_usage(
                resource_usage,
                self.runtime.config().model_input.import_limits(),
                "typed input resources",
            )
            .map_err(|_| {
                IoError::new(
                    "message_limit_exceeded",
                    "Resources exceed message import limits",
                )
            })?;
            accepted.binding.resources.push(metadata);
            attachments.push(attachment);
        }
        let activation = &accepted.request.activation;
        let options = SessionMessageOptions {
            write_roots: activation.write_roots.clone(),
            interrupt_if_pending: activation.interrupt_if_pending.clone(),
            permission_mode: activation.permission_mode,
            initial_posture: activation.initial_posture,
            response_annotations: activation.response_annotations,
            requested_harness: activation.harness.clone(),
            dispatch_mode: Some(
                activation
                    .dispatch_mode
                    .unwrap_or(MessageDispatchMode::Parallel),
            ),
            model_alias: activation.model_alias.clone(),
            reasoning_effort: activation.reasoning_effort.clone(),
            target_id: activation.target_id.clone(),
            input_destination: activation.input_destination.clone(),
            attachments,
            staged_attachment_ids: inputs.stages,
            references: inputs.references,
        };
        let receipt = self
            .send_prepared_input(
                accepted.request.message.summary(),
                "Session-Client".into(),
                principal_id.into(),
                Some(accepted.request.client_message_id.clone()),
                options,
                Some(accepted),
            )
            .await
            .map_err(|error| {
                if let Some(error) =
                    error.downcast_ref::<crate::response_annotations::ProtocolError>()
                {
                    // This preflight precedes atomic acceptance. Report the
                    // static contract conflict, not a transient dispatch error
                    // that would incorrectly invite retries of the same input.
                    return IoError::new("invalid_response_annotation_contract", error.to_string());
                }
                let code = match error
                    .downcast_ref::<MessageIngressError>()
                    .map(|error| error.kind)
                {
                    Some(MessageIngressErrorKind::Conflict) => "idempotency_conflict",
                    Some(MessageIngressErrorKind::Forbidden) => "forbidden",
                    Some(MessageIngressErrorKind::ResourceExhausted) => "message_limit_exceeded",
                    Some(MessageIngressErrorKind::InvalidArgument) => "invalid_content_syntax",
                    _ => "unavailable",
                };
                IoError::new(
                    code,
                    if code == "unavailable" {
                        // Dispatch can fail after atomic acceptance. Never tell
                        // the caller it is safe to create a fresh request ID.
                        "Acceptance could not be confirmed; retry with the same client_message_id"
                    } else {
                        "Input rejected; check the execution route and request"
                    },
                )
            })?;
        self.io_input_event(&receipt.event_id).await
    }

    pub(in crate::runtime) async fn io_input_event(
        &self,
        id: &str,
    ) -> crate::session_io::IoResult<Event> {
        self.runtime
            .query_events(crate::memory::QueryFilter {
                event_id: Some(id.into()),
                session_id: Some(self.id.clone()),
                ..Default::default()
            })
            .await
            .map_err(|_| {
                crate::session_io::IoError::new("unavailable", "Cannot read the accepted input")
            })?
            .into_iter()
            .next()
            .ok_or_else(|| {
                crate::session_io::IoError::new("unavailable", "Accepted input is not available")
            })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub async fn record(&self) -> Result<Option<SessionRecord>, RuntimeError> {
        self.runtime.get_session(&self.id).await
    }

    pub async fn send(
        &self,
        text: impl Into<String>,
        actor: impl Into<String>,
        client_message_id: Option<String>,
    ) -> Result<MessageReceipt, RuntimeError> {
        self.runtime.bind_default_principal(&self.id).await?;
        self.send_as_principal(
            text,
            actor,
            self.runtime.identity().principal_id.clone(),
            client_message_id,
        )
        .await
    }

    pub async fn send_authenticated(
        &self,
        text: impl Into<String>,
        actor: impl Into<String>,
        evidence: IdentityEvidence,
        client_message_id: Option<String>,
    ) -> Result<MessageReceipt, RuntimeError> {
        let assertion = self.runtime.authenticate_identity(evidence).await?;
        self.runtime.ensure_principal(assertion.clone()).await?;
        self.send_as_principal(text, actor, assertion.principal_id, client_message_id)
            .await
    }

    pub async fn send_as_principal(
        &self,
        text: impl Into<String>,
        actor: impl Into<String>,
        principal_id: impl Into<String>,
        client_message_id: Option<String>,
    ) -> Result<MessageReceipt, RuntimeError> {
        self.send_as_principal_with_harness(text, actor, principal_id, client_message_id, None)
            .await
    }

    pub async fn send_as_principal_with_harness(
        &self,
        text: impl Into<String>,
        actor: impl Into<String>,
        principal_id: impl Into<String>,
        client_message_id: Option<String>,
        requested_harness: Option<crate::harness::ExactHarnessRef>,
    ) -> Result<MessageReceipt, RuntimeError> {
        self.send_as_principal_with_options(
            text,
            actor,
            principal_id,
            client_message_id,
            SessionMessageOptions {
                response_annotations: None,
                requested_harness,
                ..SessionMessageOptions::default()
            },
        )
        .await
    }

    pub async fn send_as_principal_with_options(
        &self,
        text: impl Into<String>,
        actor: impl Into<String>,
        principal_id: impl Into<String>,
        client_message_id: Option<String>,
        options: SessionMessageOptions,
    ) -> Result<MessageReceipt, RuntimeError> {
        self.send_prepared_input(
            text.into(),
            actor.into(),
            principal_id.into(),
            client_message_id,
            options,
            None,
        )
        .await
    }

    pub(in crate::runtime) async fn send_prepared_input(
        &self,
        text: String,
        actor: String,
        principal_id: String,
        client_message_id: Option<String>,
        options: SessionMessageOptions,
        mut io: Option<crate::session_io::AcceptedInput>,
    ) -> Result<MessageReceipt, RuntimeError> {
        let SessionMessageOptions {
            write_roots,
            response_annotations,
            initial_posture,
            input_destination,
            requested_harness,
            attachments,
            staged_attachment_ids,
            references,
            dispatch_mode,
            model_alias,
            reasoning_effort,
            target_id,
            interrupt_if_pending,
            permission_mode,
        } = options;
        if input_destination.is_some()
            && (!write_roots.is_empty()
                || model_alias.is_some()
                || reasoning_effort.is_some()
                || target_id.is_some()
                || requested_harness.is_some()
                || initial_posture.is_some()
                || response_annotations.is_some()
                || permission_mode.is_some()
                || interrupt_if_pending.is_some())
        {
            return Err("Directed input inherits the existing work route; model, reasoning, Target, Harness, initial posture and response annotation overrides are not allowed".into());
        }
        let session = self
            .runtime
            .get_session(&self.id)
            .await?
            .ok_or_else(|| format!("Session '{}' does not exist", self.id))?;
        if session.status == crate::memory::SessionStatus::Archived {
            return Err("an archived Session cannot receive new messages".into());
        }
        let text = if io.is_some() {
            text
        } else {
            text.trim().to_string()
        };
        if text.is_empty()
            && io.is_none()
            && attachments.is_empty()
            && staged_attachment_ids.is_empty()
            && references.is_empty()
        {
            return Err("message text, attachments, and references cannot all be empty".into());
        }
        if text.chars().count() > 1_000_000 {
            return Err("message text exceeds 1,000,000 characters".into());
        }
        if references.len() > 64 {
            return Err(Box::new(MessageIngressError::new(
                MessageIngressErrorKind::InvalidArgument,
                "a message may reference at most 64 Sessions",
            )));
        }
        // Principal authority is intentionally decided by `claim_message`
        // while its Session row and binding belong to the same transaction as
        // the immutable Event and scheduler Signal. A transaction-external
        // preflight was both non-authoritative (TOCTOU) and a duplicate remote
        // read on every accepted message.
        let client_message_id = client_message_id.unwrap_or_else(|| runtime_id("client"));
        validate_client_message_id(&client_message_id)?;
        let lane = io.as_ref().and_then(|input| input.request.lane.clone());
        if let Some(lane) = lane.as_ref() {
            lane.validate(&client_message_id).map_err(|message| {
                Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    message,
                )) as RuntimeError
            })?;
            if dispatch_mode != Some(MessageDispatchMode::Parallel) {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    "Lane input requires an explicit parallel dispatch mode",
                )));
            }
        }
        let effective_annotations =
            response_annotations.unwrap_or_else(|| self.runtime.default_response_annotations());
        let staged_attachments = self
            .runtime
            .inner
            .message_attachment_stages
            .resolve_for_message(
                &principal_id,
                &self.id,
                &client_message_id,
                &staged_attachment_ids,
            )
            .await
            .map_err(attachment_stage_ingress_error)?;
        let mut attachment_usage = crate::model_input::ModelInputUsage::default();
        for attachment in &attachments {
            attachment_usage.add(attachment.data.len())?;
        }
        for attachment in &staged_attachments {
            attachment_usage.add(attachment.size_bytes)?;
        }
        crate::model_input::validate_model_input_usage(
            attachment_usage,
            self.runtime.inner.config.model_input.import_limits(),
            "this message",
        )
        .map_err(|error| {
            Box::new(MessageIngressError::new(
                MessageIngressErrorKind::ResourceExhausted,
                error.to_string(),
            )) as RuntimeError
        })?;
        let model_alias = if let Some(model_alias) = model_alias {
            let model_alias = model_alias.trim().to_string();
            if model_alias.is_empty() {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    "model_alias must not be empty; omit it to inherit the Session or Runtime model",
                )));
            }
            let options = self.runtime.inference_model_options().await?;
            if !options.iter().any(|option| option.id == model_alias) {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    format!("model '{model_alias}' is not present in the discovered and enabled model catalog"),
                )));
            }
            Some(model_alias)
        } else {
            None
        };
        let reasoning_effort = if let Some(reasoning_effort) = reasoning_effort {
            let reasoning_effort = reasoning_effort.trim();
            let parsed = crate::llm::ReasoningEffort::parse(reasoning_effort).ok_or_else(|| {
                Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    format!("unsupported reasoning effort '{reasoning_effort}'"),
                )) as RuntimeError
            })?;
            let effective_model = model_alias
                .as_deref()
                .or(session.model_alias.as_deref())
                .unwrap_or_else(|| self.runtime.inner.config.llm.model.as_str());
            if let Some(supported) = self
                .runtime
                .inference_model_options()
                .await?
                .iter()
                .find(|option| option.id == effective_model)
                .and_then(|option| option.supported_reasoning_efforts.as_ref())
            {
                if !supported
                    .iter()
                    .any(|candidate| candidate == parsed.as_str())
                {
                    return Err(Box::new(MessageIngressError::new(
                        MessageIngressErrorKind::InvalidArgument,
                        format!(
                            "reasoning effort '{}' is not supported by model '{}'",
                            parsed.as_str(),
                            effective_model
                        ),
                    )));
                }
            } else if parsed == ReasoningEffort::XHigh {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    format!("reasoning effort 'xhigh' is not declared supported by model '{effective_model}'"),
                )));
            }
            Some(parsed.as_str().to_string())
        } else {
            None
        };
        // A one-shot caller choice must exist and be authorized at ingress.
        // If it is temporarily offline, preserve it as `deferred_target_id`
        // (leaving `thread.target_id` unbound) so plain dialogue and
        // RuntimeHost tools proceed normally while physical tool preflight
        // enforces target availability without falling back locally.
        // An inherited Session default follows the same deferred rule when
        // it is offline or unavailable.
        let (target_id, deferred_target_id) = if let Some(target_id) = target_id {
            let target_id = target_id.trim().to_string();
            if target_id.is_empty() {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    "target_id must not be empty; omit it to use the default Execution Target",
                )));
            }
            let target = self
                .runtime
                .inner
                .store
                .get_execution_target(&target_id)
                .await?
                .ok_or_else(|| {
                    Box::new(MessageIngressError::new(
                        MessageIngressErrorKind::InvalidArgument,
                        format!("Execution Target '{target_id}' does not exist"),
                    )) as RuntimeError
                })?;
            if target.owner_principal_id.is_some()
                && target.owner_principal_id.as_deref() != Some(principal_id.as_str())
            {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Forbidden,
                    format!(
                        "Principal '{principal_id}' cannot route to Execution Target '{target_id}'"
                    ),
                )));
            }
            if target.status.accepts_jobs() {
                (Some(target_id), None)
            } else {
                (None, Some(target_id))
            }
        } else if input_destination.is_none() {
            if let Some(default_id) = session
                .default_target_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                let target = self
                    .runtime
                    .inner
                    .store
                    .get_execution_target(default_id)
                    .await?;
                if target.as_ref().is_some_and(|target| {
                    (target.owner_principal_id.is_none()
                        || target.owner_principal_id.as_deref() == Some(principal_id.as_str()))
                        && target.status.accepts_jobs()
                }) {
                    (Some(default_id.to_string()), None)
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };
        let mut target_id = target_id;
        let request_roots = if write_roots.is_empty() {
            None
        } else {
            let local = crate::execution_target::DEFAULT_EXECUTION_TARGET_ID;
            let config = self.runtime.config();
            if !config.execution_targets.local_enabled
                || !config.edge_execution.capability_leases_enabled
                || target_id
                    .as_deref()
                    .or(deferred_target_id.as_deref())
                    .or(session.default_target_id.as_deref())
                    .is_some_and(|id| id != local)
            {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Forbidden,
                    "write_roots requires enabled leases on the local execution node",
                )));
            }
            let target = self
                .runtime
                .inner
                .store
                .get_execution_target(local)
                .await?
                .filter(|target| {
                    target.kind == crate::memory::ExecutionTargetKind::InProcessLocal
                        && target.status.accepts_jobs()
                        && target
                            .owner_principal_id
                            .as_ref()
                            .is_none_or(|id| id == &principal_id)
                })
                .ok_or_else(|| {
                    MessageIngressError::new(
                        MessageIngressErrorKind::Forbidden,
                        "Local execution node is unavailable",
                    )
                })?;
            target_id = Some(local.to_owned());
            let profile = self.runtime.inner.permissions.startup_profile();
            let prepared = crate::permission::write_roots::prepare(
                write_roots.clone(),
                &profile,
                target.policy_digest,
                config.edge_execution.capability_lease_ttl.as_secs(),
            );
            match prepared {
                Ok(roots) => Some(serde_json::to_value(roots)?),
                // A lost response can be retried after unmount. Use only the
                // requested paths for the store's authorized fingerprint match.
                // Without directory identities this cannot issue a new lease:
                // new_lease() would reject it and roll the transaction back.
                Err(_)
                    if io.is_none()
                        && self
                            .runtime
                            .inner
                            .store
                            .message_event_id(&self.id, &client_message_id)
                            .await?
                            .is_some() =>
                {
                    Some(json!({"paths": write_roots}))
                }
                Err(e) => {
                    return Err(Box::new(MessageIngressError::new(
                        MessageIngressErrorKind::InvalidArgument,
                        format!("Invalid write_roots: {e}"),
                    )))
                }
            }
        };
        let event_id = runtime_id("msg");
        // Keep the admission lease through claim_message's durable root/Thread
        // commit; collection must not observe a gap between selection and ownership.
        let resolved_harness = if let Some(reference) = requested_harness {
            let id = reference.id.trim();
            let version = reference.version.trim();
            if id.is_empty() || version.is_empty() {
                return Err("Harness id and version must not be empty".into());
            }
            let harness = self
                .runtime
                .inner
                .harness_registry
                .get_for_new_work(id, version)
                .ok_or_else(|| format!("Harness '{id}@{version}' is not installed"))?;
            let artifact_hash = harness.artifact_hash().ok_or_else(|| {
                format!("Harness '{id}@{version}' has no artifact hash and cannot be bound exactly")
            })?;
            Some((id.to_string(), version.to_string(), artifact_hash, harness))
        } else {
            None
        };
        // Resolve every logical reference before importing attachment bytes.
        // A rejected reference must not leave a pending attachment manifest
        // for startup recovery to clean later.
        let mut canonical_references = Vec::with_capacity(references.len());
        let mut referenced_session_ids = std::collections::HashSet::new();
        for reference in references {
            let crate::sdk::MessageReferenceInput::Session { session_id } = reference;
            let session_id = session_id.trim();
            if session_id.is_empty() {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    "Session reference is missing session_id",
                )));
            }
            if !referenced_session_ids.insert(session_id.to_string()) {
                continue;
            }
            let referenced = self.runtime.get_session(session_id).await?.ok_or_else(|| {
                Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    format!("referenced Session '{session_id}' does not exist"),
                )) as RuntimeError
            })?;
            if referenced.status == crate::memory::SessionStatus::Archived {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Conflict,
                    format!("referenced Session '{session_id}' is archived"),
                )));
            }
            if referenced.agent_id != session.agent_id {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Forbidden,
                    format!(
                        "referenced Session '{session_id}' does not belong to the current Agent"
                    ),
                )));
            }
            if !self
                .runtime
                .inner
                .store
                .verify_session_principal(session_id, &principal_id)
                .await?
            {
                return Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Forbidden,
                    format!("Principal '{principal_id}' may not reference Session '{session_id}'"),
                )));
            }
            canonical_references.push(json!({
                "kind": "session",
                "session_id": referenced.id,
                "title": referenced.title,
                "context_id": referenced.context_id,
                "agent_id": referenced.agent_id,
            }));
        }
        let attachment_workspace_root = if self.runtime.inner.config.execution_targets.local_enabled
        {
            Some(
                self.runtime
                    .inner
                    .permissions
                    .profile()
                    .workspace_root
                    .clone(),
            )
        } else {
            None
        };
        let prepared_attachments = crate::model_input::prepare_message_input_imports_for_workspace(
            &self.runtime.inner.config.background_task.artifact_dir,
            attachment_workspace_root.as_deref(),
            &self.id,
            &event_id,
            attachments,
            staged_attachments,
            self.runtime.inner.config.model_input.import_limits(),
        )
        .await?;
        let visible_reply = interrupt_if_pending
            .as_ref()
            .and_then(|interrupt| interrupt.visible_reply.as_ref());
        let verified_excerpt = visible_reply.and_then(|visible| {
            self.runtime
                .inner
                .bus
                .verified_visible_reply(&self.id, visible)
        });
        // If the visible prefix is no longer verifiable, keep the original
        // turn live and admit the new input independently.
        let dispatch_mode = if visible_reply.is_some() && verified_excerpt.is_none() {
            Some(MessageDispatchMode::Parallel)
        } else {
            dispatch_mode
        };
        let dispatch_mode = dispatch_mode.unwrap_or_else(|| {
            if self
                .runtime
                .inner
                .config
                .orchestrator
                .interrupt_dialogue_on_new_message
            {
                MessageDispatchMode::Interrupt
            } else {
                MessageDispatchMode::FollowUp
            }
        });
        // Resolve the Context routing switch at ingress. A later Dashboard
        // toggle must not change the meaning of a message that was already
        // accepted, and participant child Evaluations must never recursively
        // fan out through the Mesh again.
        let coordination_mode =
            if actor == crate::experimental::COGNITIVE_COORDINATION_PARTICIPANT_ACTOR {
                "local"
            } else if self
                .runtime
                .context_capability_binding(
                    &session.context_id,
                    crate::experimental::COGNITIVE_COORDINATION,
                )
                .await?
                .is_some_and(|binding| binding.enabled)
            {
                "required"
            } else {
                "local"
            };
        let mut payload = serde_json::Map::from_iter([
            ("context_id".to_string(), json!(session.context_id)),
            ("session_id".to_string(), json!(self.id)),
            ("principal_id".to_string(), json!(principal_id)),
            ("client_message_id".to_string(), json!(client_message_id)),
            ("text".to_string(), json!(text)),
            ("dispatch_mode".to_string(), json!(dispatch_mode.as_str())),
            ("coordination_mode".to_string(), json!(coordination_mode)),
        ]);
        if let Some(interrupt) = interrupt_if_pending {
            payload.insert(
                "interrupt_if_pending".into(),
                json!(interrupt.client_message_id),
            );
        }
        if let Some(excerpt) = verified_excerpt {
            payload.insert("interrupt_excerpt_candidate".into(), excerpt);
        }
        if let Some(mode) = permission_mode {
            payload.insert("request_permission_mode".into(), json!(mode));
        }
        if let Some(roots) = request_roots {
            payload.insert(crate::permission::write_roots::KEY.into(), roots);
        }
        if let Some(lane) = lane {
            payload.insert("lane".into(), serde_json::to_value(lane)?);
        }
        if let Some(posture) = initial_posture {
            payload.insert("initial_posture".into(), json!(posture));
        }
        if let Some(protocol) = response_annotations {
            payload.insert("requested_response_annotations".into(), json!(protocol));
        }
        // Freeze the resolved default in the accepted Event, never in the raw
        // Request fingerprint. Directed input is rebound by its locked owner.
        if input_destination.is_none() && !effective_annotations.is_off() {
            payload.insert("response_annotations".into(), json!(effective_annotations));
        }
        if input_destination.is_none() {
            // An ordinary input begins its own Turn. Directed steering joins
            // existing work and must not advertise itself as that Turn's root.
            payload.insert("root_turn_id".to_string(), json!(event_id));
        }
        if let Some(destination) = input_destination {
            payload.insert(
                "input_destination".into(),
                serde_json::to_value(destination)?,
            );
        }
        if let Some(model_alias) = model_alias {
            payload.insert("model_alias".to_string(), json!(model_alias));
        }
        if let Some(reasoning_effort) = reasoning_effort {
            payload.insert("reasoning_effort".to_string(), json!(reasoning_effort));
        }
        if let Some(target_id) = target_id {
            payload.insert("target_id".to_string(), json!(target_id));
        }
        if let Some(deferred_target_id) = deferred_target_id {
            payload.insert("deferred_target_id".to_string(), json!(deferred_target_id));
        }
        if !canonical_references.is_empty() {
            payload.insert("references".to_string(), Value::Array(canonical_references));
        }
        if !prepared_attachments.metadata().is_empty() {
            payload.insert(
                "attachments".to_string(),
                Value::Array(prepared_attachments.metadata().to_vec()),
            );
        }
        if let Some((id, version, artifact_hash, _)) = &resolved_harness {
            payload.insert("requested_harness_id".to_string(), json!(id));
            payload.insert("requested_harness_version".to_string(), json!(version));
            payload.insert(
                "requested_harness_artifact_hash".to_string(),
                json!(artifact_hash),
            );
        }
        if let Some(input) = io.as_mut() {
            input.binding.resources = prepared_attachments
                .metadata()
                .iter()
                .enumerate()
                .map(|(index, metadata)| {
                    let mut owned =
                        crate::session_io::resources::public_metadata(&event_id, metadata);
                    if let Some(original) = input.binding.resources.get(index) {
                        owned["original_resource_id"] = original["resource_id"].clone();
                    }
                    owned
                })
                .collect();
            let context_resources = prepared_attachments
                .metadata()
                .iter()
                .map(|metadata| {
                    crate::session_io::resources::workspace_metadata(&event_id, metadata)
                })
                .collect::<Vec<_>>();
            let context_overhead = crate::session_io::projection::input_overhead(&input.binding)
                .saturating_sub(crate::session_io::projection::resource_bytes(
                    &input.binding.resources,
                ))
                .saturating_add(crate::session_io::projection::resource_bytes(
                    &context_resources,
                ));
            if let Err(error) = crate::session_io::projection::validate_budget(
                &input.request.message,
                &input.binding.input,
                &input.binding.limits,
                context_overhead,
            ) {
                discard_message_attachments(prepared_attachments, &event_id).await;
                return Err(error.into());
            }
            // A typed input has the same policy semantics as ordinary ingress:
            // only caller-supplied fields are task overrides. Recording today's
            // default here used to turn inheritance into a fixed Thread policy.
            // Actual model/effort facts belong to each physical model attempt.
            input.binding.execution = json!({
                "dispatch_mode":payload.get("dispatch_mode"), "model_alias":payload.get("model_alias"),
                "reasoning_effort":payload.get("reasoning_effort"), "target_id":payload.get("target_id"),
                "harness_id":payload.get("requested_harness_id"), "harness_version":payload.get("requested_harness_version"),
                "harness_hash":payload.get("requested_harness_artifact_hash"),
            });
            if let Some(deferred) = payload.get("deferred_target_id") {
                input.binding.execution["deferred_target_id"] = deferred.clone();
            }
            if let Some(preference) = initial_posture {
                input.binding.execution["initial_posture"] = json!(preference);
            }
            if let Some(protocol) = payload.get("response_annotations") {
                input.binding.execution["response_annotations"] = protocol.clone();
                if protocol.as_str() == Some("on")
                    && !input.binding.accept_formats.iter().any(|binding| {
                        binding.format.id == crate::session_io::response::ANNOTATIONS_FORMAT
                    })
                {
                    let annotations = self.runtime.inner.session_io.resolve(
                        &crate::session_io::Format::new(
                            crate::session_io::response::ANNOTATIONS_FORMAT,
                            "1",
                        ),
                        "json",
                        "registered",
                    )?;
                    // This effective display-output policy is frozen together
                    // with the accepted annotation mode. The original request
                    // and its idempotency fingerprint remain byte-identical.
                    input.binding.accept_formats.push(annotations);
                }
            }
            payload.insert("session_io".into(), serde_json::to_value(input)?);
        }
        let event = Event::new(
            event_id.clone(),
            actor,
            if io.is_some() {
                crate::event::TYPE_SESSION_MESSAGE
            } else {
                TYPE_USER_MESSAGE
            }
            .to_string(),
            "chat/user_message".to_string(),
            payload,
        );
        self.runtime.inner.observability.begin_turn(
            &event_id,
            Some(&session.context_id),
            Some(&self.id),
        );
        let claim_started = std::time::Instant::now();
        let pending = self.runtime.inner.store.claim_message(
            &self.id,
            &client_message_id,
            &event,
            dispatch_mode,
        );
        let pending = crate::session_io::interruption::with_streams(
            dispatch_mode,
            &self.runtime.inner.bus,
            pending,
        );
        let claim = match &self.runtime.inner.versions {
            Some(versions) if !event.payload.contains_key("lane") => {
                versions
                    .admit(&self.id, &principal_id, &client_message_id, pending)
                    .await
            }
            _ => pending.await,
        };
        let claim_duration = claim_started.elapsed();
        let claim_outcome = if claim.is_ok() { "ok" } else { "error" };
        self.runtime.inner.observability.record_storage_command(
            self.runtime.inner.store.storage_backend_name(),
            "claim_message",
            claim_duration,
            claim_outcome,
        );
        self.runtime.inner.observability.record_turn_stage(
            &event_id,
            Some(&session.context_id),
            Some(&self.id),
            "ingress.claim_message",
            claim_duration,
            claim_outcome,
            claim.as_ref().err().map(|_| "message_claim_failed"),
        );
        if claim.is_ok() {
            self.runtime
                .inner
                .observability
                .mark_turn_boundary(&event_id, "ingress.claim_message.completed");
        }
        let claim = match claim {
            Ok(claim) => claim,
            Err(error) => {
                tracing::error!(
                    session_id = %self.id,
                    client_message_id = %client_message_id,
                    event_id = %event_id,
                    error = %error,
                    event_code = "runtime.message_claim_failed",
                    "Session message acceptance transaction failed"
                );
                self.runtime
                    .inner
                    .observability
                    .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                discard_message_attachments(prepared_attachments, &event_id).await;
                return Err(error);
            }
        };
        // A conditional interrupt may become a parallel input under the
        // store lock. Report the committed route, not the caller's intent.
        let committed_mode = |accepted: &Event| {
            if accepted
                .payload
                .get("dispatch_mode")
                .and_then(serde_json::Value::as_str)
                == Some(MessageDispatchMode::Parallel.as_str())
            {
                MessageDispatchMode::Parallel
            } else {
                dispatch_mode
            }
        };
        match claim {
            MessageClaim::Existing {
                event_id: existing_event_id,
            } => {
                self.runtime.inner.observability.discard_turn(&event_id);
                discard_message_attachments(prepared_attachments, &event_id).await;
                let accepted = if dispatch_mode == MessageDispatchMode::Interrupt
                    || event
                        .payload
                        .contains_key(crate::permission::write_roots::KEY)
                {
                    Some(self.io_input_event(&existing_event_id).await?)
                } else {
                    None
                };
                Ok(MessageReceipt {
                    write_lease: if event
                        .payload
                        .contains_key(crate::permission::write_roots::KEY)
                    {
                        accepted
                            .as_ref()
                            .and_then(crate::permission::write_roots::receipt)
                    } else {
                        None
                    },
                    event_id: existing_event_id,
                    client_message_id,
                    duplicate: true,
                    interrupted: false,
                    dispatch_mode: accepted.as_ref().map_or(dispatch_mode, committed_mode),
                })
            }
            MessageClaim::Conflict {
                event_id: existing_event_id,
            } => {
                self.runtime
                    .inner
                    .observability
                    .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                discard_message_attachments(prepared_attachments, &event_id).await;
                Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Conflict,
                    format!(
                        "client_message_id '{}' is already bound to a different request Event '{}'",
                        client_message_id, existing_event_id
                    ),
                )))
            }
            MessageClaim::InactiveSession => {
                self.runtime
                    .inner
                    .observability
                    .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                discard_message_attachments(prepared_attachments, &event_id).await;
                Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Conflict,
                    "an archived Session cannot receive new messages",
                )))
            }
            MessageClaim::ForbiddenPrincipal { principal_id } => {
                self.runtime
                    .inner
                    .observability
                    .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                discard_message_attachments(prepared_attachments, &event_id).await;
                Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Forbidden,
                    format!(
                        "Principal '{}' is not bound to Session '{}'; message rejected",
                        principal_id, self.id
                    ),
                )))
            }
            MessageClaim::InvalidReference { message } => {
                self.runtime
                    .inner
                    .observability
                    .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                discard_message_attachments(prepared_attachments, &event_id).await;
                Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::InvalidArgument,
                    message,
                )))
            }
            MessageClaim::InactiveReference { session_id } => {
                self.runtime
                    .inner
                    .observability
                    .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                discard_message_attachments(prepared_attachments, &event_id).await;
                Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Conflict,
                    format!("referenced Session '{session_id}' is archived"),
                )))
            }
            MessageClaim::ForbiddenReference {
                session_id,
                principal_id,
            } => {
                self.runtime
                    .inner
                    .observability
                    .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                discard_message_attachments(prepared_attachments, &event_id).await;
                Err(Box::new(MessageIngressError::new(
                    MessageIngressErrorKind::Forbidden,
                    format!("Principal '{principal_id}' may not reference Session '{session_id}'"),
                )))
            }
            MessageClaim::Accepted { event, interrupted } => {
                let dispatch_mode = committed_mode(&event);
                if let Err(error) = prepared_attachments.commit().await {
                    // The immutable Event owns the Event-specific links now.
                    // Startup reconciliation can safely remove a leftover
                    // manifest after observing that Event.
                    tracing::warn!(
                        event_id = %event.id,
                        error = %error,
                        event_code = "runtime.message_attachment_commit_deferred",
                        "Message attachments committed, but pending-manifest cleanup was deferred"
                    );
                }
                if let Err(error) = self
                    .runtime
                    .inner
                    .message_attachment_stages
                    .mark_consumed(
                        &principal_id,
                        &self.id,
                        &client_message_id,
                        &staged_attachment_ids,
                        &event.id,
                    )
                    .await
                {
                    tracing::warn!(
                        event_id = %event.id,
                        error = %error,
                        event_code = "runtime.message_attachment_stages.consume_deferred",
                        "Message attachment stages were bound by the Event but their draft status update was deferred"
                    );
                }
                // claim_message committed the immutable Event and its
                // Dialogue Thread Signal atomically.  Dispatch only the
                // already-durable fact; routing it through publish() would
                // re-enter the legacy Event -> Signal Outbox bridge.
                if let Some(interrupted) = interrupted.as_ref() {
                    if let Some(reply_id) = interrupted.reply_event_id.as_deref() {
                        if let Err(error) = async {
                            let reply = self.io_input_event(reply_id).await?;
                            self.runtime.inner.bus.dispatch_persisted(reply).await
                        }
                        .await
                        {
                            tracing::warn!(
                                event_id = reply_id,
                                %error,
                                event_code = "runtime.interrupted_reply_dispatch_failed",
                                "Cannot dispatch the durable interrupted reply"
                            );
                        }
                    }
                    self.runtime
                        .inner
                        .orchestrator
                        .notify_dialogue_interruption(&self.id, interrupted);
                }
                let event_id = event.id.clone();
                let write_lease = crate::permission::write_roots::receipt(&event);
                let dispatch_started = std::time::Instant::now();
                let dispatch = self.runtime.inner.bus.dispatch_persisted(event).await;
                let dispatch_duration = dispatch_started.elapsed();
                let dispatch_outcome = if dispatch.is_ok() { "ok" } else { "error" };
                self.runtime.inner.observability.record_turn_stage(
                    &event_id,
                    Some(&session.context_id),
                    Some(&self.id),
                    "ingress.dispatch",
                    dispatch_duration,
                    dispatch_outcome,
                    dispatch.as_ref().err().map(|_| "event_dispatch_failed"),
                );
                if dispatch.is_err() {
                    self.runtime
                        .inner
                        .observability
                        .mark_turn_status(&event_id, crate::observability::TurnTraceStatus::Failed);
                }
                dispatch?;
                Ok(MessageReceipt {
                    write_lease,
                    event_id,
                    client_message_id,
                    duplicate: false,
                    interrupted: interrupted.is_some(),
                    dispatch_mode,
                })
            }
        }
    }

    pub fn cancel(&self) -> bool {
        self.runtime.cancel_session(&self.id)
    }

    pub async fn cancel_durable(&self, reason: &str) -> Result<usize, RuntimeError> {
        self.runtime.cancel_session_durable(&self.id, reason).await
    }

    pub async fn inspect_context(&self) -> Result<crate::sexpr::SExpr, RuntimeError> {
        self.runtime.inspect_session_context(&self.id).await
    }

    pub async fn inspect_context_view(&self) -> Result<ContextView, RuntimeError> {
        self.runtime.inspect_session_context_view(&self.id).await
    }

    pub async fn events(&self, after_sequence: Option<u64>) -> Result<Vec<Event>, RuntimeError> {
        self.runtime
            .query_events(QueryFilter {
                session_id: Some(self.id.clone()),
                after_sequence,
                latest_k: after_sequence.is_none().then_some(1_000),
                top_k: after_sequence.is_some().then_some(1_000),
                ..Default::default()
            })
            .await
    }

    pub async fn retry_dialogue_turn(
        &self,
        root_turn_id: impl Into<String>,
        expected_thread_revision: u64,
        expected_result_event_id: impl Into<String>,
        retry_request_id: impl Into<String>,
    ) -> Result<DialogueTurnRetryReceipt, RuntimeError> {
        self.runtime.bind_default_principal(&self.id).await?;
        self.retry_dialogue_turn_as_principal(
            root_turn_id,
            self.runtime.identity().principal_id.clone(),
            expected_thread_revision,
            expected_result_event_id,
            retry_request_id,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn retry_dialogue_turn_as_principal(
        &self,
        root_turn_id: impl Into<String>,
        principal_id: impl Into<String>,
        expected_thread_revision: u64,
        expected_result_event_id: impl Into<String>,
        retry_request_id: impl Into<String>,
    ) -> Result<DialogueTurnRetryReceipt, RuntimeError> {
        let session = self
            .runtime
            .get_session(&self.id)
            .await?
            .ok_or_else(|| format!("Session '{}' does not exist", self.id))?;
        if session.status == crate::memory::SessionStatus::Archived {
            return Err("an archived Session cannot restart a DialogueTurn".into());
        }
        let principal_id = principal_id.into();
        if !self
            .runtime
            .inner
            .store
            .verify_session_principal(&self.id, &principal_id)
            .await?
        {
            return Err(format!(
                "Principal '{}' is not bound to Session '{}'; DialogueTurn restart rejected",
                principal_id, self.id
            )
            .into());
        }
        let root_turn_id = root_turn_id.into();
        let retry_request_id = retry_request_id.into();
        if root_turn_id.trim().is_empty() || retry_request_id.trim().is_empty() {
            return Err("root_turn_id and retry_request_id must not be empty".into());
        }
        let expected_result_event_id = expected_result_event_id.into();
        let thread = self
            .runtime
            .inner
            .store
            .get_thread_by_root(&root_turn_id)
            .await?
            .ok_or_else(|| format!("DialogueTurn '{}' does not exist", root_turn_id))?;
        if thread.session_id != self.id || thread.context_id != session.context_id {
            return Err(format!(
                "DialogueTurn '{}' does not belong to Session '{}'",
                root_turn_id, self.id
            )
            .into());
        }
        if thread
            .initiating_principal_id
            .as_deref()
            .is_some_and(|owner| owner != principal_id)
        {
            return Err(
                "the current Principal cannot restart a DialogueTurn initiated by another identity"
                    .into(),
            );
        }

        let digest = Sha256::digest(
            format!("{}\0{}\0{}", self.id, root_turn_id, retry_request_id).as_bytes(),
        );
        let event_id = format!("dialogue_retry_{digest:x}");
        let event_id = event_id[..48].to_string();
        let existing_retry_event = self
            .runtime
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(event_id.clone()),
                context_id: Some(session.context_id.clone()),
                ..QueryFilter::default()
            })
            .await?
            .into_iter()
            .find(|stored| stored.id == event_id);
        let recovery_target_id = if let Some(existing) = existing_retry_event.as_ref() {
            existing
                .payload
                .get("recovery_target_id")
                .and_then(Value::as_str)
                .map(str::to_string)
        } else {
            let result_event = self
                .runtime
                .inner
                .store
                .query(QueryFilter {
                    event_id: Some(expected_result_event_id.clone()),
                    context_id: Some(session.context_id.clone()),
                    ..QueryFilter::default()
                })
                .await?
                .into_iter()
                .find(|stored| stored.id == expected_result_event_id);
            let target_recovery_required = result_event.as_ref().is_some_and(|event| {
                event.topic == "chat/reply"
                    && event
                        .payload
                        .get("runtime_failure_kind")
                        .and_then(Value::as_str)
                        == Some("execution_target_required")
                    && event
                        .payload
                        .get("physical_action_started")
                        .and_then(Value::as_bool)
                        == Some(false)
            });
            if target_recovery_required {
                let target_id = session
                    .default_target_id
                    .clone()
                    .or_else(|| {
                        result_event.as_ref().and_then(|event| {
                            event
                                .payload
                                .get("selected_target_id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|id| !id.is_empty())
                                .map(ToOwned::to_owned)
                        })
                    })
                    .ok_or(
                        "connect and select an online Execution Target before continuing this task",
                    )?;
                let target = self
                    .runtime
                    .inner
                    .store
                    .get_execution_target(&target_id)
                    .await?
                    .ok_or_else(|| {
                        format!("selected Execution Target '{target_id}' does not exist")
                    })?;
                if target.owner_principal_id.is_some()
                    && target.owner_principal_id.as_deref() != Some(principal_id.as_str())
                {
                    return Err(format!(
                        "Principal '{}' cannot recover this task on Execution Target '{}'",
                        principal_id, target_id
                    )
                    .into());
                }
                if !target.status.accepts_jobs() {
                    return Err(
                        format!("selected Execution Target '{}' is not online", target_id).into(),
                    );
                }
                Some(target_id)
            } else {
                None
            }
        };
        let mut retry_payload = serde_json::Map::from_iter([
            ("context_id".to_string(), json!(session.context_id)),
            ("session_id".to_string(), json!(self.id)),
            ("principal_id".to_string(), json!(principal_id)),
            ("root_turn_id".to_string(), json!(root_turn_id)),
            ("thread_id".to_string(), json!(thread.id)),
            ("retry_request_id".to_string(), json!(retry_request_id)),
            (
                "previous_result_event_id".to_string(),
                json!(expected_result_event_id),
            ),
            ("runtime_force_evaluation".to_string(), json!(true)),
        ]);
        if let Some(target_id) = recovery_target_id.as_ref() {
            retry_payload.insert("recovery_target_id".to_string(), json!(target_id));
            retry_payload.insert(
                "recovery_action".to_string(),
                json!("connect_execution_target"),
            );
        }
        let event = Event::new(
            event_id.clone(),
            "Runtime-DialogueRetry".to_string(),
            TYPE_INFER_REQUEST.to_string(),
            "chat/dialogue_retry".to_string(),
            retry_payload,
        );
        let restart_request = DialogueTurnRetryRequest {
            expected_thread_revision,
            expected_result_event_id,
            recovery_target_id,
            event: event.clone(),
        };
        let mutation = match self
            .runtime
            .inner
            .scheduler_kernel
            .execute(crate::controllers::DialogueController::restart_turn(
                &thread,
                restart_request,
                "Runtime-DialogueRetry",
            ))
            .await?
        {
            crate::scheduler::KernelResult::DialogueTurnRestarted(mutation) => mutation,
            _ => {
                return Err(
                    "Scheduler Kernel returned an invalid DialogueTurn restart result".into(),
                )
            }
        };
        let (thread_id, generation, duplicate) = match mutation {
            DialogueTurnRetryMutation::Accepted {
                thread_id,
                generation,
            } => (thread_id, generation, false),
            DialogueTurnRetryMutation::Existing {
                thread_id,
                generation,
            } => (thread_id, generation, true),
            DialogueTurnRetryMutation::Conflict { current } => {
                return Err(format!(
                    "DialogueTurn changed: expected r{}, current r{} / generation {}",
                    expected_thread_revision, current.revision, current.generation
                )
                .into());
            }
            DialogueTurnRetryMutation::Rejected { reason, .. } => return Err(reason.into()),
            DialogueTurnRetryMutation::NotFound => {
                return Err(format!("DialogueTurn '{}' does not exist", root_turn_id).into());
            }
        };

        // The retry Event and its Signal Outbox were committed atomically by
        // the Store. Dispatch the exact durable representation; the Outbox
        // remains the crash-safe fallback and materialization is idempotent.
        let durable_event = self
            .runtime
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(event_id.clone()),
                context_id: Some(session.context_id),
                ..QueryFilter::default()
            })
            .await?
            .into_iter()
            .find(|stored| stored.id == event_id)
            .ok_or_else(|| format!("DialogueTurn retry Event '{}' was not persisted", event_id))?;
        self.runtime
            .inner
            .bus
            .dispatch_persisted(durable_event)
            .await?;
        Ok(DialogueTurnRetryReceipt {
            event_id,
            root_turn_id,
            thread_id,
            generation,
            duplicate,
        })
    }
}

#[derive(Clone)]
pub struct AgentHandle {
    pub(in crate::runtime) runtime: MorphzRuntime,
    pub(in crate::runtime) id: String,
}

impl AgentHandle {
    pub fn id(&self) -> &str {
        &self.id
    }

    pub async fn record(&self) -> Result<Option<AgentRecord>, RuntimeError> {
        self.runtime.get_agent(&self.id).await
    }
}

#[derive(Clone)]
pub struct ContextHandle {
    pub(in crate::runtime) runtime: MorphzRuntime,
    pub(in crate::runtime) id: String,
}

impl ContextHandle {
    pub fn id(&self) -> &str {
        &self.id
    }

    pub async fn record(&self) -> Result<Option<CognitiveContextRecord>, RuntimeError> {
        self.runtime.get_context(&self.id).await
    }

    pub async fn sessions(&self, archived: bool) -> Result<Vec<SessionRecord>, RuntimeError> {
        self.runtime.list_context_sessions(&self.id, archived).await
    }
}

pub(in crate::runtime) fn runtime_id(prefix: &str) -> String {
    let sequence = RUNTIME_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!(
        "{}_{}_{}_{}",
        prefix,
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        std::process::id(),
        sequence
    )
}

pub(in crate::runtime) fn absolute_runtime_path(path: impl AsRef<std::path::Path>) -> PathBuf {
    let path = path.as_ref();
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

pub(in crate::runtime) fn env_flag_enabled(name: &str) -> bool {
    std::env::var(name)
        .ok()
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}
