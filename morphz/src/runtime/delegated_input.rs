use super::*;
use crate::event::{TYPE_AGENT_CALL, TYPE_SESSION_MESSAGE};
use crate::memory::SessionStatus;

fn field<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    event.payload.get(key)?.as_str()
}

impl MorphzRuntime {
    /// Resolve the Human input behind a running delegation. This is explicit
    /// authority evidence for a Host, never a change to the child's Context.
    pub(crate) async fn delegated_thread_input(
        &self,
        initial: &ThreadInputSourceView,
    ) -> Result<Option<ThreadInputSource>, RuntimeError> {
        if initial.thread.context_id.starts_with("fork-ctx-") {
            return Ok(None);
        }
        if !matches!(
            initial.source.as_ref(),
            Some(ThreadInputSource::Input { input_event, .. })
                if input_event.actor == "System-Delegation"
        ) {
            return Ok(None);
        }
        let Some(principal_id) = initial.thread.initiating_principal_id.as_deref() else {
            return Ok(None);
        };
        let mut view = initial.clone();
        let mut sessions = HashSet::new();
        let depth = self
            .inner
            .config
            .orchestrator
            .max_delegation_depth
            .clamp(1, 64);
        for hop in 0..=depth {
            let ThreadInputSourceView { thread, source } = view;
            if thread.initiating_principal_id.as_deref() != Some(principal_id)
                || thread.agent_id != initial.thread.agent_id
                || !sessions.insert(thread.session_id.clone())
                || !self
                    .verify_session_principal(&thread.session_id, principal_id)
                    .await?
            {
                return Ok(None);
            }
            let Some(session) = self.get_session(&thread.session_id).await? else {
                return Ok(None);
            };
            if session.context_id != thread.context_id
                || session.agent_id != thread.agent_id
                || session.status == SessionStatus::Archived
            {
                return Ok(None);
            }
            let Some(ThreadInputSource::Input { input_event, .. }) = source else {
                return Ok(None);
            };
            if hop > 0
                && input_event.actor == "Session-Client"
                && input_event.event_type == TYPE_SESSION_MESSAGE
                && input_event.topic == "chat/user_message"
                && input_event.payload.contains_key("session_io")
                && input_matches_thread_scope(&input_event, &thread)
            {
                return Ok(Some(ThreadInputSource::DelegatedInput {
                    input_event,
                    origin_session_id: thread.session_id,
                    origin_context_id: thread.context_id,
                }));
            }
            if hop == depth
                || input_event.actor != "System-Delegation"
                || input_event.event_type != TYPE_USER_MESSAGE
                || input_event.topic != "chat/user_message"
                || !input_event.id.starts_with("delegation_start_")
                || !input_matches_thread_scope(&input_event, &thread)
            {
                return Ok(None);
            }
            let Some(id) = field(&input_event, "delegation_id") else {
                return Ok(None);
            };
            let Some(delegation) = self.get_delegation(id).await? else {
                return Ok(None);
            };
            if delegation.status != DelegationStatus::Running
                || delegation.agent_id != thread.agent_id
                || delegation.child_session_id != thread.session_id
                || delegation.child_context_id != thread.context_id
                || delegation.initiating_principal_id.as_deref() != Some(principal_id)
                || field(&input_event, "return_session_id") != Some(&delegation.parent_session_id)
                || field(&input_event, "return_context_id") != Some(&delegation.parent_context_id)
            {
                return Ok(None);
            }
            let Some(suffix) = delegation.id.strip_prefix("delegation_") else {
                return Ok(None);
            };
            let Some(request) = self
                .query_events(QueryFilter {
                    event_id: Some(format!("delegate_request_{suffix}")),
                    session_id: Some(delegation.parent_session_id.clone()),
                    context_id: Some(delegation.parent_context_id.clone()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .next()
            else {
                return Ok(None);
            };
            if request.event_type != TYPE_AGENT_CALL
                || request.topic != "chat/delegate"
                || request.actor != format!("Parent-Agent-{}", delegation.parent_session_id)
                || field(&request, "delegation_id") != Some(id)
                || field(&request, "child_session_id") != Some(&thread.session_id)
                || field(&request, "child_context_id") != Some(&thread.context_id)
                || field(&request, "principal_id") != Some(principal_id)
            {
                return Ok(None);
            }
            let (Some(thread_id), Some(activation_id), Some(root_turn_id)) = (
                field(&request, "thread_id"),
                field(&request, "activation_id"),
                field(&request, "root_turn_id"),
            ) else {
                return Ok(None);
            };
            let Some(activation) = self
                .inner
                .store
                .get_thread_activation(activation_id)
                .await?
            else {
                return Ok(None);
            };
            if activation.session_id != delegation.parent_session_id
                || activation.context_id != delegation.parent_context_id
                || activation.agent_id != thread.agent_id
                || activation.initiating_principal_id.as_deref() != Some(principal_id)
                || activation.root_turn_id != root_turn_id
                || !self
                    .verify_session_principal(&activation.session_id, principal_id)
                    .await?
            {
                return Ok(None);
            }
            let Some(parent) = self
                .session_thread_input_source(&activation.session_id, thread_id)
                .await?
            else {
                return Ok(None);
            };
            if parent.thread.root_turn_id != root_turn_id
                || parent.thread.context_id != activation.context_id
            {
                return Ok(None);
            }
            view = parent;
        }
        Ok(None)
    }
}

impl MorphzRuntime {
    /// Trusted local Host only. The Agent receives an immutable handle, never a path.
    pub async fn pin_yao_project(
        &self,
        session_id: &str,
        project: &crate::memory::fork_workspace::YaoProject,
    ) -> Result<String, RuntimeError> {
        let scope = self.branch_owner(session_id).await?;
        self.inner
            .store
            .register_fork_project(&scope, project)
            .await
    }
    pub async fn revoke_yao_project(
        &self,
        session_id: &str,
        handle: &str,
    ) -> Result<(), RuntimeError> {
        let scope = self.branch_owner(session_id).await?;
        self.inner.store.revoke_fork_project(&scope, handle).await
    }
    /// Trusted Host retention decision. Repeat with the same delegation and
    /// digest until the receipt says complete. No UI or model dispatch.
    pub async fn end_branch_retention(
        &self,
        session_id: &str,
        delegation_id: &str,
        expected_initial_digest: &str,
    ) -> Result<crate::memory::cognitive_branch::RetentionReceipt, RuntimeError> {
        let owner = self.branch_owner(session_id).await?;
        self.inner
            .store
            .end_branch_retention(&crate::memory::cognitive_branch::EndRetention {
                owner,
                delegation_id: delegation_id.into(),
                expected_initial_digest: expected_initial_digest.into(),
            })
            .await
    }
    async fn branch_owner(
        &self,
        session_id: &str,
    ) -> Result<crate::memory::cognitive_snapshot::Scope, RuntimeError> {
        let s = self
            .get_session(session_id)
            .await?
            .ok_or("Project scope unavailable")?;
        if s.agent_id != self.identity().agent_id || s.context_id.starts_with("fork-ctx-") {
            return Err("Project scope unavailable".into());
        }
        Ok(crate::memory::cognitive_snapshot::Scope {
            context_id: s.context_id,
            session_id: session_id.into(),
            principal_id: self.identity().principal_id.clone(),
        })
    }
}
