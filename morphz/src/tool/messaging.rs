use super::*;

pub struct SendMessageTool {
    pub(in crate::tool) bus: Arc<InMemoryEventBus>,
    pub(in crate::tool) sessions: Arc<dyn SessionStore>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct SendMessageArgs {
    pub(in crate::tool) session_id: String,
    pub(in crate::tool) content: String,
}

impl SendMessageTool {
    pub fn new(bus: Arc<InMemoryEventBus>, sessions: Arc<dyn SessionStore>) -> Self {
        Self { bus, sessions }
    }
}

#[async_trait::async_trait]
impl Tool for SendMessageTool {
    fn name(&self) -> &str {
        "send_message"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Send a passive user-visible message or status report to another authorized Session of the same Agent (same Principal, or Collaborator reporting to Owner; does not end current Evaluation or wake target; never target active Session).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["session_id", "content"],
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: SendMessageArgs = serde_json::from_str(arguments)?;
        let source_session_id = CURRENT_SESSION_ID
            .try_with(Clone::clone)
            .map_err(|_| "send_message is missing the current Session route")?;
        let source_context_id = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .map_err(|_| "send_message is missing the current Context route")?;
        let attempt_id = CURRENT_ATTEMPT_ID
            .try_with(Clone::clone)
            .map_err(|_| "send_message is missing the current Evaluation route")?;
        let target_session_id = args.session_id.trim();
        if target_session_id.is_empty() {
            return Err("send_message.session_id must not be empty".into());
        }
        if target_session_id == source_session_id {
            return Err(
                "send_message cannot reply to the current active Session; return final content using the active response format instead".into(),
            );
        }
        if args.content.trim().is_empty() {
            return Err("send_message.content must not be empty".into());
        }
        if args.content.chars().count() > 1_000_000 {
            return Err("send_message.content exceeds 1,000,000 characters".into());
        }
        let source = self
            .sessions
            .get_session(&source_session_id)
            .await?
            .ok_or("Current Session does not exist")?;
        let target = self
            .sessions
            .get_session(target_session_id)
            .await?
            .ok_or_else(|| format!("Target Session '{target_session_id}' does not exist"))?;
        if source.agent_id != target.agent_id {
            return Err(
                "send_message can deliver only to a Session owned by the same Agent".into(),
            );
        }
        if target.status == SessionStatus::Archived {
            return Err("Target Session is archived and cannot receive new messages".into());
        }
        let initiating_principal_id = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
        if let Some(sender_principal) = initiating_principal_id.as_deref() {
            let same_principal = self
                .sessions
                .verify_session_principal(&target.id, sender_principal)
                .await?;
            let allowed = if same_principal {
                true
            } else if sender_principal.starts_with("morphz:collab:") {
                let target_principals = self.sessions.list_session_principals(&target.id).await?;
                !target_principals.is_empty()
                    && target_principals.iter().all(|p| {
                        p.principal_id.starts_with("morphz:owner:")
                            || matches!(
                                p.principal_id.as_str(),
                                "host-local-operator" | "principal-default"
                            )
                    })
            } else if let Some(service_ns) = sender_principal.strip_prefix("morphz:service:") {
                let owner_principal = format!("morphz:owner:{service_ns}");
                let target_principals = self.sessions.list_session_principals(&target.id).await?;
                !target_principals.is_empty()
                    && target_principals.iter().all(|p| {
                        p.principal_id == owner_principal
                            || matches!(
                                p.principal_id.as_str(),
                                "host-local-operator" | "principal-default"
                            )
                    })
            } else {
                false
            };
            if !allowed {
                return Err(format!(
                    "Principal '{sender_principal}' may not deliver a message to target Session '{target_session_id}'"
                )
                .into());
            }
        }

        let digest =
            sha256_hex(format!("{attempt_id}\0{target_session_id}\0{}", args.content).as_bytes());
        let event_id = format!("outbound_{}_{}", attempt_id, &digest[..16]);
        let mut payload = serde_json::Map::from_iter([
            (
                "context_id".to_string(),
                serde_json::json!(target.context_id),
            ),
            ("session_id".to_string(), serde_json::json!(target.id)),
            (
                "source_context_id".to_string(),
                serde_json::json!(source_context_id),
            ),
            (
                "source_session_id".to_string(),
                serde_json::json!(source_session_id),
            ),
            ("attempt_id".to_string(), serde_json::json!(attempt_id)),
            ("text".to_string(), serde_json::json!(args.content)),
        ]);
        let causal_route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
        if let Some(principal_id) = &initiating_principal_id {
            payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
        }
        extend_causal_route(&mut payload, causal_route.as_ref());
        self.bus
            .publish(Event::new(
                event_id.clone(),
                "Agent-Morphz".to_string(),
                TYPE_AGENT_CALL.to_string(),
                "chat/outbound_message".to_string(),
                payload,
            ))
            .await?;
        Ok(serde_json::json!({
            "status": "sent",
            "session_id": target_session_id,
            "event_id": event_id,
            "guidance": "The message was delivered to the target Session; the current Evaluation has not ended. If the current active Session needs a reply, return final content using the active response format and its enabled annotation contract."
        })
        .to_string())
    }
}

/// Durable, symmetric Session-to-Session coordination. Unlike
/// `send_message`, this tool does not emit an Assistant message into the
/// target dialogue. It commits a distinct internal Event and wakes a fresh
/// DialogueTurn owned by the target Session.
pub struct SessionSignalTool {
    pub(in crate::tool) bus: Arc<InMemoryEventBus>,
    pub(in crate::tool) events: Arc<dyn EventStore>,
    pub(in crate::tool) sessions: Arc<dyn SessionStore>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct SessionSignalArgs {
    pub(in crate::tool) session_id: String,
    pub(in crate::tool) content: String,
}

impl SessionSignalTool {
    pub fn new(
        bus: Arc<InMemoryEventBus>,
        events: Arc<dyn EventStore>,
        sessions: Arc<dyn SessionStore>,
    ) -> Self {
        Self {
            bus,
            events,
            sessions,
        }
    }
}

#[async_trait::async_trait]
impl Tool for SessionSignalTool {
    fn name(&self) -> &str {
        "session_signal"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Send an internal coordination signal to wake a DialogueTurn in another Session bound to the same Principal of the same Agent (use send_message for passive cross-principal reports to Owner; does not end current Evaluation).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["session_id", "content"],
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: SessionSignalArgs = serde_json::from_str(arguments)?;
        let source_session_id = CURRENT_SESSION_ID
            .try_with(Clone::clone)
            .map_err(|_| "session_signal is missing the current Session route")?;
        let source_context_id = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .map_err(|_| "session_signal is missing the current Context route")?;
        let source_attempt_id = CURRENT_ATTEMPT_ID
            .try_with(Clone::clone)
            .map_err(|_| "session_signal is missing the current Evaluation route")?;
        let causal_route = CURRENT_CAUSAL_ROUTE
            .try_with(Clone::clone)
            .map_err(|_| "session_signal is missing the current Activation causal route")?
            .ok_or("session_signal can execute only within a persisted Activation")?;
        let target_session_id = args.session_id.trim();
        let content = args.content.trim();
        if target_session_id.is_empty() {
            return Err("session_signal.session_id must not be empty".into());
        }
        if target_session_id == source_session_id {
            return Err("session_signal can deliver only to another Session".into());
        }
        if content.is_empty() {
            return Err("session_signal.content must not be empty".into());
        }
        if content.chars().count() > 1_000_000 {
            return Err("session_signal.content exceeds 1,000,000 characters".into());
        }

        let source = self
            .sessions
            .get_session(&source_session_id)
            .await?
            .ok_or("Current Session does not exist")?;
        if source.context_id != source_context_id {
            return Err("Current Session and Context have inconsistent causal routes".into());
        }
        let target = self
            .sessions
            .get_session(target_session_id)
            .await?
            .ok_or_else(|| format!("Target Session '{target_session_id}' does not exist"))?;
        if source.agent_id != target.agent_id {
            return Err("session_signal does not currently allow cross-Agent delivery".into());
        }
        if target.status == SessionStatus::Archived {
            return Err(
                "Target Session is archived and cannot receive internal coordination messages"
                    .into(),
            );
        }
        let initiating_principal_id = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
        if let Some(sender_principal) = initiating_principal_id.as_deref() {
            if !self
                .sessions
                .verify_session_principal(&source.id, sender_principal)
                .await?
            {
                return Err(format!(
                    "Principal '{sender_principal}' is not bound to source Session '{source_session_id}'"
                )
                .into());
            }
            if !self
                .sessions
                .verify_session_principal(&target.id, sender_principal)
                .await?
            {
                return Err(format!(
                    "Principal '{sender_principal}' may not signal target Session '{target_session_id}'"
                )
                .into());
            }
        }

        let digest = sha256_hex(
            format!(
                "{}\0{}\0{}\0{}",
                source_attempt_id, causal_route.activation_id, target_session_id, content
            )
            .as_bytes(),
        );
        let event_id = format!("session_signal_{}_{}", source_attempt_id, &digest[..16]);
        let root_event = self
            .events
            .query(QueryFilter {
                event_id: Some(causal_route.root_turn_id.clone()),
                context_id: Some(source_context_id.clone()),
                session_id: Some(source_session_id.clone()),
                ..QueryFilter::default()
            })
            .await?
            .into_iter()
            .find(|event| event.id == causal_route.root_turn_id);
        let reply_to_event_id = root_event
            .as_ref()
            .filter(|event| event.topic == "chat/session_signal")
            .map(|event| event.id.clone());
        let correlation_id = root_event
            .as_ref()
            .filter(|event| event.topic == "chat/session_signal")
            .and_then(|event| event.payload.get("correlation_id"))
            .and_then(serde_json::Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| event_id.clone());
        let mut payload = serde_json::Map::from_iter([
            ("agent_id".to_string(), serde_json::json!(&target.agent_id)),
            (
                "context_id".to_string(),
                serde_json::json!(&target.context_id),
            ),
            ("session_id".to_string(), serde_json::json!(&target.id)),
            (
                "source_context_id".to_string(),
                serde_json::json!(&source_context_id),
            ),
            (
                "source_session_id".to_string(),
                serde_json::json!(&source_session_id),
            ),
            (
                "source_thread_id".to_string(),
                serde_json::json!(&causal_route.thread_id),
            ),
            (
                "source_activation_id".to_string(),
                serde_json::json!(&causal_route.activation_id),
            ),
            (
                "source_attempt_id".to_string(),
                serde_json::json!(&source_attempt_id),
            ),
            (
                "source_root_turn_id".to_string(),
                serde_json::json!(&causal_route.root_turn_id),
            ),
            (
                "source_trigger_event_id".to_string(),
                serde_json::json!(&causal_route.trigger_event_id),
            ),
            (
                "correlation_id".to_string(),
                serde_json::json!(&correlation_id),
            ),
            ("dedupe_id".to_string(), serde_json::json!(&event_id)),
            ("text".to_string(), serde_json::json!(content)),
            (
                "cross_context".to_string(),
                serde_json::json!(source_context_id != target.context_id),
            ),
        ]);
        if let Some(reply_to_event_id) = &reply_to_event_id {
            payload.insert(
                "reply_to_event_id".to_string(),
                serde_json::json!(reply_to_event_id),
            );
        }
        if let Some(principal_id) = &initiating_principal_id {
            payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
        }
        let event = Event::new(
            event_id.clone(),
            "Agent-SessionSignal".to_string(),
            TYPE_SESSION_SIGNAL.to_string(),
            "chat/session_signal".to_string(),
            payload,
        );
        match self.sessions.claim_session_signal(&event).await? {
            SessionSignalClaim::Accepted { event } => {
                self.bus.dispatch_persisted(event).await?;
                Ok(serde_json::json!({
                    "status": "signalled",
                    "session_id": target_session_id,
                    "event_id": event_id,
                    "correlation_id": correlation_id,
                    "duplicate": false,
                    "guidance": "The target Session has an independent internal DialogueTurn. Continue the current Evaluation normally; use session_signal again only when further coordination is needed."
                })
                .to_string())
            }
            SessionSignalClaim::Existing { event_id } => Ok(serde_json::json!({
                "status": "signalled",
                "session_id": target_session_id,
                "event_id": event_id,
                "correlation_id": correlation_id,
                "duplicate": true,
                "guidance": "This logical Signal was already committed; no duplicate target Activation was created."
            })
            .to_string()),
            SessionSignalClaim::InactiveSession => {
                Err("Target Session is archived and cannot receive internal coordination messages".into())
            }
            SessionSignalClaim::ForbiddenPrincipal { principal_id } => Err(format!(
                "Principal '{principal_id}' may not deliver an internal coordination message to target Session '{target_session_id}'"
            )
            .into()),
        }
    }
}

/// Durable control plane for long-running Shell processes. ExecutionJob owns
/// lifecycle truth; the process-local map only retains the live PGID and output
/// cache required to interact with a process owned by this Runtime instance.
pub(in crate::tool) fn new_background_claimant_id() -> String {
    static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(0);
    let instance = NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed);
    let mut random = [0_u8; 16];
    let nonce = if getrandom::fill(&mut random).is_ok() {
        random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    } else {
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap_or_default()
            .to_string()
    };
    format!(
        "background-runtime:{}:{nonce}:{instance}",
        std::process::id()
    )
}
