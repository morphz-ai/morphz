use super::{write_roots, PermissionError, PermissionMode};
use crate::event::{is_input_event, Event};
use crate::memory::{
    EventStore, QueryFilter, SessionStore, ThreadActivationRecord, ThreadKind, ThreadRecord,
    ThreadSupervisorKind,
};
use crate::orchestrator::context::ContextEngine;
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Default)]
pub(crate) struct RequestPermissions {
    pub mode: Option<PermissionMode>,
    pub roots: Option<Arc<write_roots::Scope>>,
}

async fn find_root_input_event(
    events: &dyn EventStore,
    context_id: &str,
    event_id: &str,
) -> Result<Option<Event>, PermissionError> {
    Ok(events
        .query(QueryFilter {
            event_id: Some(event_id.to_string()),
            context_id: Some(context_id.to_string()),
            top_k: Some(1),
            ..Default::default()
        })
        .await?
        .into_iter()
        .next())
}

async fn resolve_root_input_permissions(
    events: &dyn EventStore,
    activation: &ThreadActivationRecord,
) -> Result<Option<RequestPermissions>, PermissionError> {
    let Some(input) =
        find_root_input_event(events, &activation.context_id, &activation.root_turn_id).await?
    else {
        return Ok(None);
    };
    Ok(Some(RequestPermissions {
        mode: input_mode(&input, activation)?,
        roots: write_roots::scope(Some(&input), &activation.agent_id)?,
    }))
}

impl RequestPermissions {
    /// Physical jobs and resumed plans run outside the Evaluation's task-local
    /// scope. Never apply the preset of an unrelated Activation to their route.
    pub(crate) async fn for_execution(
        engine: &ContextEngine,
        activation_id: &str,
        agent: &str,
        context: &str,
        session: &str,
        principal: Option<&str>,
    ) -> Result<Option<Self>, PermissionError> {
        let store = engine
            .session_store()
            .ok_or("Missing execution SessionStore")?;
        let events = engine.event_store();
        Self::for_execution_stores(
            events.as_ref(),
            store.as_ref(),
            activation_id,
            agent,
            context,
            session,
            principal,
        )
        .await
    }

    /// Resolves execution-scoped request permissions directly from Event and Session stores
    /// when a caller runs outside `ContextEngine` (such as Edge approval escalation).
    pub(crate) async fn for_execution_stores(
        events: &dyn EventStore,
        sessions: &dyn SessionStore,
        activation_id: &str,
        agent: &str,
        context: &str,
        session: &str,
        principal: Option<&str>,
    ) -> Result<Option<Self>, PermissionError> {
        let Some(activation) = sessions.get_thread_activation(activation_id).await? else {
            return Ok(None);
        };
        if activation.agent_id != agent
            || activation.context_id != context
            || activation.session_id != session
            || activation.initiating_principal_id.as_deref() != principal
        {
            return Err("Request permission Activation does not match the execution route".into());
        }
        Self::resolve_with_stores(events, sessions, &activation)
            .await
            .map(Some)
    }

    /// A schedule_tx spawn owns a synthetic root. Its durable creator is the
    /// authority for the request preset, even after wake-up or runner restart.
    /// File leases and one-shot approval grants remain on their original Thread.
    pub(crate) async fn resolve(
        engine: &ContextEngine,
        activation: &ThreadActivationRecord,
    ) -> Result<Self, PermissionError> {
        let events = engine.event_store();
        match engine.session_store() {
            Some(sessions) => {
                Self::resolve_with_stores(events.as_ref(), sessions.as_ref(), activation).await
            }
            None => Ok(resolve_root_input_permissions(events.as_ref(), activation)
                .await?
                .unwrap_or_default()),
        }
    }

    /// Resolves request-level permission mode and write roots across `schedule_tx` ancestry.
    pub(crate) async fn resolve_with_stores(
        events: &dyn EventStore,
        sessions: &dyn SessionStore,
        activation: &ThreadActivationRecord,
    ) -> Result<Self, PermissionError> {
        if let Some(resolved) = resolve_root_input_permissions(events, activation).await? {
            return Ok(resolved);
        }
        if activation.initiating_principal_id.is_none() {
            return Ok(Self::default());
        }
        let Some(mut child) = sessions
            .get_thread_by_root(&activation.root_turn_id)
            .await?
        else {
            return Ok(Self::default());
        };
        let same_scope = |thread: &ThreadRecord| {
            thread.agent_id == activation.agent_id
                && thread.context_id == activation.context_id
                && thread.session_id == activation.session_id
                && thread.initiating_principal_id == activation.initiating_principal_id
        };
        if !same_scope(&child) {
            return Err("Request permission Thread does not match the invoking scope".into());
        }
        let mut visited = HashSet::new();
        while let Some(origin_id) = spawn_origin(&child) {
            if visited.len() >= 64 || !visited.insert(child.id.clone()) {
                return Err("Invalid request permission ancestry".into());
            }
            let Some(origin) = sessions.get_thread_activation(origin_id).await? else {
                // A native scheduler invocation can create detached work
                // without a persisted Evaluation. It has no request preset
                // or leases to inherit. Store errors and mismatches still fail.
                if child.supervision.is_detached() {
                    return Ok(Self::default());
                }
                return Err("Missing request permission origin".into());
            };
            if origin.agent_id != activation.agent_id
                || origin.context_id != activation.context_id
                || origin.session_id != activation.session_id
                || origin.initiating_principal_id != activation.initiating_principal_id
            {
                return Err("Request permission origin is outside the invoking scope".into());
            }
            let parent = sessions
                .get_thread_by_root(&origin.root_turn_id)
                .await?
                .ok_or("Missing request permission origin Thread")?;
            if child
                .supervision
                .parent_thread_id
                .as_ref()
                .is_some_and(|id| id != &parent.id)
                || !same_scope(&parent)
            {
                return Err("Request permission origin Thread does not match".into());
            }
            if let Some(input) =
                find_root_input_event(events, &origin.context_id, &origin.root_turn_id).await?
            {
                return Ok(Self {
                    mode: input_mode(&input, &origin)?,
                    roots: None,
                });
            }
            child = parent;
        }
        Ok(Self::default())
    }
}

fn spawn_origin(thread: &ThreadRecord) -> Option<&str> {
    let route = &thread.supervision;
    if thread.kind != ThreadKind::Execution || thread.executor_kind != "self" {
        return None;
    }
    // Detached work deliberately has no parent link. Independent recurring
    // schedules and Objective primaries have no spawning Evaluation.
    if route.is_detached()
        || (route.parent_thread_id.is_some()
            && matches!(
                route.supervisor_kind,
                ThreadSupervisorKind::Thread | ThreadSupervisorKind::Objective
            ))
    {
        route.origin_evaluation_id.as_deref()
    } else {
        None
    }
}

fn input_mode(
    input: &Event,
    activation: &ThreadActivationRecord,
) -> Result<Option<PermissionMode>, PermissionError> {
    let Some(mode) = input.payload.get("request_permission_mode") else {
        return Ok(None);
    };
    let field = |key: &str| input.payload.get(key).and_then(serde_json::Value::as_str);
    if !is_input_event(input)
        || input.id != activation.root_turn_id
        || field("context_id") != Some(&activation.context_id)
        || field("session_id") != Some(&activation.session_id)
        || field("principal_id") != activation.initiating_principal_id.as_deref()
    {
        return Err("Request permission input does not match the invoking scope".into());
    }
    Ok(Some(serde_json::from_value(mode.clone())?))
}
