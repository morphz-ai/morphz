use super::errors::{
    classify_cognitive_version_error, classify_message_attachment_stage_error,
    classify_session_approval_error, SdkError, SdkErrorCode, SdkResult,
};
use super::types::{
    CreateMessageAttachmentStageCommand, RetryDialogueTurnCommand, SendMessageCommand,
    SessionEventStream, SessionEventsQuery,
};
use super::MorphzSdk;
use crate::event::Event;
use crate::identity::PrincipalAssertion;
use crate::memory::{NewSession, SessionRecord, SessionUpdate};
use crate::runtime::{
    DialogueTurnRetryReceipt, MessageIngressError, MessageIngressErrorKind, MessageReceipt,
    RuntimeEventStream, SessionMessageOptions,
};

impl MorphzSdk {
    pub async fn create_session(
        &self,
        principal: PrincipalAssertion,
        session: NewSession,
    ) -> SdkResult<SessionRecord> {
        self.create_session_with_evaluation(
            principal,
            session,
            crate::memory::InitialSessionEvaluation::default(),
        )
        .await
    }

    pub async fn create_session_with_evaluation(
        &self,
        principal: PrincipalAssertion,
        session: NewSession,
        evaluation: crate::memory::InitialSessionEvaluation,
    ) -> SdkResult<SessionRecord> {
        self.create_session_with_options(
            principal,
            session,
            crate::memory::InitialSessionOptions {
                evaluation,
                context_sharing: crate::memory::SessionContextSharing::Shared,
            },
        )
        .await
    }

    pub async fn create_session_with_options(
        &self,
        principal: PrincipalAssertion,
        session: NewSession,
        options: crate::memory::InitialSessionOptions,
    ) -> SdkResult<SessionRecord> {
        crate::memory::product_page::validate_title(&session.title)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        if let Some(parent_session_id) = session.parent_session_id.as_deref() {
            self.authorize_session(&principal.principal_id, parent_session_id)
                .await?;
        }
        self.runtime
            .create_session_for_principal_with_options(session, principal, options)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    /// Explicitly binds a legacy Session after a trusted ingress has looked up
    /// its pre-existing ownership mapping. The SDK never guesses this mapping.
    pub async fn bind_existing_session(
        &self,
        principal: PrincipalAssertion,
        session_id: &str,
    ) -> SdkResult<SessionRecord> {
        let session = self
            .runtime
            .get_session(session_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })?;
        self.runtime
            .bind_session_principal(session_id, principal)
            .await
            .map_err(SdkError::internal)?;
        Ok(session)
    }

    /// Adopts legacy Sessions that have no active Principal binding into the
    /// built-in Principal used by a single-user/default host. Sessions already
    /// owned by an ingress Principal are never changed: operator visibility is
    /// an authorization concern, not Session participation. This deliberately
    /// never runs in trusted-gateway mode, where only the gateway owns legacy
    /// Session ownership mappings.
    pub async fn adopt_sessions_for_default_principal(
        &self,
        principal: PrincipalAssertion,
        include_archived: bool,
    ) -> SdkResult<usize> {
        self.runtime
            .bind_unbound_sessions_to_principal(principal, include_archived)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn get_session(
        &self,
        principal_id: &str,
        session_id: &str,
    ) -> SdkResult<SessionRecord> {
        self.authorize_session(principal_id, session_id).await
    }

    pub async fn update_session(
        &self,
        principal_id: &str,
        session_id: &str,
        update: SessionUpdate,
    ) -> SdkResult<SessionRecord> {
        self.authorize_session(principal_id, session_id).await?;
        if let Some(Some(target_id)) = update.default_target_id.as_ref() {
            let target = self
                .inspect_execution_target(principal_id, target_id)
                .await?;
            if !crate::browser_edge::accepts_session(&target, session_id) {
                return Err(SdkError::new(
                    SdkErrorCode::NotFound,
                    "Execution Target is unavailable in this Session",
                ));
            }
        }
        self.runtime
            .update_session(session_id, update)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })
    }

    /// Change only the Evaluation model policy of a Session from the
    /// administrative control plane.
    ///
    /// This deliberately bypasses participant authorization because it does
    /// not impersonate a participant or append conversation data. Keep title,
    /// lifecycle, and every other Session mutation on `update_session`.
    pub async fn set_session_model_as_operator(
        &self,
        session_id: &str,
        model_alias: Option<String>,
    ) -> SdkResult<SessionRecord> {
        self.set_session_evaluation_policy_as_operator(session_id, Some(model_alias), None)
            .await
    }

    /// Change only the model-evaluation policy of a Session from the
    /// administrative control plane. Conversation authorship and lifecycle
    /// remain protected by participant authorization.
    pub async fn set_session_evaluation_policy_as_operator(
        &self,
        session_id: &str,
        model_alias: Option<Option<String>>,
        reasoning_effort: Option<Option<String>>,
    ) -> SdkResult<SessionRecord> {
        self.runtime
            .update_session(
                session_id,
                SessionUpdate {
                    title: None,
                    status: None,
                    model_alias,
                    reasoning_effort,
                    permission_mode: None,
                    sandbox_mode: None,
                    default_target_id: None,
                    default_target_if_unset: false,
                    context_sharing: None,
                },
            )
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })
    }

    /// Change whether a Session's conversation history participates in other
    /// Sessions' automatic Context working sets from the administrative
    /// control plane. Owning Principals may also update this via `update_session`.
    pub async fn set_session_context_sharing_as_operator(
        &self,
        session_id: &str,
        sharing: crate::memory::SessionContextSharing,
    ) -> SdkResult<SessionRecord> {
        self.runtime
            .set_session_context_sharing(session_id, sharing)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })
    }

    /// Principal and all caller-supplied filters are applied in the native seek,
    /// before the row budget. The cursor is not a grant.
    pub async fn list_sessions_page(
        &self,
        principal_id: &str,
        mut query: crate::memory::RuntimeDirectoryQuery,
    ) -> SdkResult<crate::memory::RuntimeDirectoryPage> {
        query.kind = crate::memory::RuntimeDirectoryKind::Sessions;
        query.principal_id = Some(principal_id.into());
        self.runtime
            .read_runtime_directory_page(query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn create_message_attachment_stage(
        &self,
        principal: &PrincipalAssertion,
        command: CreateMessageAttachmentStageCommand,
    ) -> SdkResult<crate::model_input::MessageAttachmentStage> {
        let session = self
            .authorize_session(&principal.principal_id, &command.session_id)
            .await?;
        if session.status == crate::memory::SessionStatus::Archived {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "an archived Session cannot accept attachment drafts",
            ));
        }
        self.runtime
            .message_attachment_stages()
            .create(
                crate::model_input::NewMessageAttachmentStage {
                    stage_id: command.stage_id,
                    principal_id: principal.principal_id.clone(),
                    session_id: command.session_id,
                    client_message_id: command.client_message_id,
                    name: command.name,
                    media_type: command.media_type,
                    size_bytes: command.size_bytes,
                    expected_sha256: command.expected_sha256,
                },
                self.runtime.config().model_input.import_limits(),
            )
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn inspect_message_attachment_stage(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        stage_id: &str,
    ) -> SdkResult<crate::model_input::MessageAttachmentStage> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        self.runtime
            .message_attachment_stages()
            .inspect(&principal.principal_id, session_id, stage_id)
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn list_message_attachment_stages(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        client_message_id: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::model_input::MessageAttachmentStagePage> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        let page = self
            .runtime
            .message_attachment_stages()
            .list(
                &principal.principal_id,
                session_id,
                client_message_id,
                cursor,
                limit,
            )
            .await
            .map_err(classify_message_attachment_stage_error)?;
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        Ok(page)
    }

    pub async fn upload_message_attachment_stage<S, B, E>(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        stage_id: &str,
        offset: u64,
        stream: S,
    ) -> SdkResult<crate::model_input::MessageAttachmentStage>
    where
        S: futures_util::Stream<Item = Result<B, E>>,
        B: AsRef<[u8]>,
        E: std::fmt::Display,
    {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        self.runtime
            .message_attachment_stages()
            .upload(
                &principal.principal_id,
                session_id,
                stage_id,
                offset,
                stream,
            )
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn cancel_message_attachment_stage(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        stage_id: &str,
    ) -> SdkResult<()> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        self.runtime
            .message_attachment_stages()
            .cancel(&principal.principal_id, session_id, stage_id)
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn send_message(
        &self,
        principal: &PrincipalAssertion,
        command: SendMessageCommand,
    ) -> SdkResult<MessageReceipt> {
        // Runtime ingress validates the Session and optional Target before any
        // durable side effect, while the source Principal is authoritatively
        // revalidated inside the atomic `claim_message` transaction. Repeating
        // those directory reads in this SDK facade adds no authority and turns
        // one remote ingress into a chain of duplicate PostgreSQL round trips.
        self.runtime
            .session(command.session_id)
            .send_as_principal_with_options(
                command.text,
                command.actor,
                principal.principal_id.clone(),
                command.client_message_id,
                SessionMessageOptions {
                    write_roots: command.write_roots,
                    interrupt_if_pending: None,
                    permission_mode: None,
                    initial_posture: command.initial_posture,
                    response_annotations: command.response_annotations,
                    input_destination: command.input_destination,
                    requested_harness: command.harness,
                    attachments: command.attachments,
                    staged_attachment_ids: command.staged_attachment_ids,
                    references: command.references,
                    dispatch_mode: command.dispatch_mode,
                    model_alias: command.model_alias,
                    reasoning_effort: command.reasoning_effort,
                    target_id: command.target_id,
                },
            )
            .await
            .map_err(|error| {
                let code = error
                    .downcast_ref::<MessageIngressError>()
                    .map(|error| match error.kind {
                        MessageIngressErrorKind::InvalidArgument => SdkErrorCode::InvalidArgument,
                        MessageIngressErrorKind::ResourceExhausted => {
                            SdkErrorCode::ResourceExhausted
                        }
                        MessageIngressErrorKind::Conflict => SdkErrorCode::Conflict,
                        MessageIngressErrorKind::Forbidden => SdkErrorCode::Forbidden,
                    })
                    .unwrap_or(SdkErrorCode::InvalidArgument);
                SdkError::new(code, error.to_string())
            })
    }

    pub async fn retry_dialogue_turn(
        &self,
        principal: &PrincipalAssertion,
        command: RetryDialogueTurnCommand,
    ) -> SdkResult<DialogueTurnRetryReceipt> {
        self.authorize_session(&principal.principal_id, &command.session_id)
            .await?;
        self.runtime
            .session(command.session_id)
            .retry_dialogue_turn_as_principal(
                command.root_turn_id,
                principal.principal_id.clone(),
                command.expected_thread_revision,
                command.expected_result_event_id,
                command.retry_request_id,
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    pub async fn session_events(
        &self,
        principal_id: &str,
        query: SessionEventsQuery,
    ) -> SdkResult<Vec<Event>> {
        self.authorize_session(principal_id, &query.session_id)
            .await?;
        self.runtime
            .query_events(query.into_filter()?)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn authorize_session(
        &self,
        principal_id: &str,
        session_id: &str,
    ) -> SdkResult<SessionRecord> {
        let session = self
            .runtime
            .get_session(session_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })?;
        let bound = self
            .runtime
            .verify_session_principal(session_id, principal_id)
            .await
            .map_err(SdkError::internal)?;
        if !bound {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                format!(
                    "Principal '{principal_id}' is not a participant in Session '{session_id}'"
                ),
            ));
        }
        Ok(session)
    }

    pub async fn session_pending_approvals(
        &self,
        principal_id: &str,
        session_id: &str,
    ) -> SdkResult<crate::runtime::SessionApprovalPage> {
        self.session_pending_approvals_page(principal_id, session_id, &Default::default())
            .await
    }
    pub async fn session_pending_approvals_page(
        &self,
        principal_id: &str,
        session_id: &str,
        query: &crate::memory::ApprovalPageRequest,
    ) -> SdkResult<crate::runtime::SessionApprovalPage> {
        self.authorize_session(principal_id, session_id).await?;
        query
            .validate()
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        self.runtime
            .session_pending_approvals_page(
                &crate::memory::ApprovalDecisionAuthority {
                    principal_id: principal_id.into(),
                    session_id: session_id.into(),
                },
                query,
            )
            .await
            .map_err(classify_session_approval_error)
    }

    pub async fn session_approval(
        &self,
        principal_id: &str,
        session_id: &str,
        approval_id: &str,
    ) -> SdkResult<crate::runtime::SessionApprovalView> {
        self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .session_approval(
                &crate::memory::ApprovalDecisionAuthority {
                    principal_id: principal_id.into(),
                    session_id: session_id.into(),
                },
                approval_id,
            )
            .await
            .map_err(classify_session_approval_error)
    }

    pub async fn decide_session_approval(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        approval_id: &str,
        command: crate::runtime::SessionApprovalCommand,
    ) -> SdkResult<crate::runtime::SessionApprovalView> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        if command.expected_revision == 0 {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "expected_revision must be positive",
            ));
        }
        self.runtime
            .decide_session_approval(
                crate::memory::ApprovalDecisionAuthority {
                    principal_id: principal.principal_id.clone(),
                    session_id: session_id.into(),
                },
                approval_id,
                command,
            )
            .await
            .map_err(classify_session_approval_error)
    }

    pub fn subscribe_all(&self, capacity: usize) -> RuntimeEventStream {
        self.runtime.subscribe("*", capacity)
    }

    pub async fn subscribe_session(
        &self,
        principal_id: &str,
        session_id: &str,
        capacity: usize,
    ) -> SdkResult<SessionEventStream> {
        self.authorize_session(principal_id, session_id).await?;
        Ok(SessionEventStream {
            inner: self.runtime.subscribe("*", capacity),
            session_id: session_id.to_string(),
        })
    }

    pub async fn list_cognitive_versions(
        &self,
        principal_id: &str,
        session_id: &str,
        before_created: Option<&str>,
        before_event_id: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::runtime::CognitiveVersionPage> {
        let before = match (before_created, before_event_id) {
            (Some(c), Some(e)) => Some((c, e)),
            (None, None) => None,
            _ => {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "before_created and before_event_id must be paired",
                ));
            }
        };
        self.runtime
            .session(session_id)
            .list_cognitive_versions_as_principal(principal_id, before, limit)
            .await
            .map_err(classify_cognitive_version_error)
    }

    pub async fn inspect_cognitive_version(
        &self,
        principal_id: &str,
        session_id: &str,
        client_message_id: &str,
        event_id: &str,
    ) -> SdkResult<crate::runtime::CognitiveVersionSummary> {
        self.runtime
            .session(session_id)
            .inspect_cognitive_version_as_principal(principal_id, client_message_id, event_id)
            .await
            .map_err(classify_cognitive_version_error)
    }

    pub async fn cognitive_rewind(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        client_message_id: &str,
        event_id: &str,
        command_id: &str,
        options: crate::runtime::RewindOptions,
    ) -> SdkResult<crate::runtime::CognitiveRewindReceipt> {
        self.runtime
            .session(session_id)
            .cognitive_rewind_with_options_as_principal(
                &principal.principal_id,
                client_message_id,
                event_id,
                command_id,
                options,
            )
            .await
            .map_err(classify_cognitive_version_error)
    }
}
