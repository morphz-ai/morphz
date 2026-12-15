use super::*;

pub struct RuntimeEventStream {
    pub(in crate::runtime) receiver: tokio::sync::mpsc::Receiver<Event>,
    pub(in crate::runtime) bus: Weak<InMemoryEventBus>,
    pub(in crate::runtime) subscription_id: String,
}

pub(in crate::runtime) fn reply_matches_turn(
    event: &Event,
    session_id: &str,
    root_turn_id: &str,
) -> bool {
    event.topic == "chat/reply"
        && crate::memory::causal_payload_string(event, "session_id") == Some(session_id)
        && crate::memory::causal_payload_string(event, "root_turn_id") == Some(root_turn_id)
}

impl RuntimeEventStream {
    pub async fn recv(&mut self) -> Option<Event> {
        self.receiver.recv().await
    }

    pub fn try_recv(&mut self) -> Result<Event, tokio::sync::mpsc::error::TryRecvError> {
        self.receiver.try_recv()
    }
}

impl Drop for RuntimeEventStream {
    fn drop(&mut self) {
        if let Some(bus) = self.bus.upgrade() {
            bus.unsubscribe(&self.subscription_id);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MessageReceipt {
    /// Initial receipt, not a claim that a replayed lease is still active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_lease: Option<crate::permission::WriteLeaseReceipt>,
    pub event_id: String,
    pub client_message_id: String,
    pub duplicate: bool,
    /// True when this message atomically replaced a still-thinking
    /// DialogueTurn. Once a turn has produced an Execution Thread, new input
    /// is concurrent and this remains false.
    #[serde(default)]
    pub interrupted: bool,
    /// Effective per-message scheduling mode after resolving the configured
    /// default at ingress.
    pub dispatch_mode: MessageDispatchMode,
}

#[derive(Debug, Clone, Default)]
pub struct SessionMessageOptions {
    /// Trusted host assertion for this request's local execution scope only.
    pub write_roots: Vec<String>,
    pub interrupt_if_pending: Option<crate::session_io::ConditionalInterrupt>,
    pub permission_mode: Option<crate::permission::PermissionMode>,
    /// One-shot request choice, resolved once and frozen on the resulting Thread.
    pub response_annotations: Option<crate::response_annotations::Protocol>,
    pub initial_posture: Option<crate::session_io::InitialPosture>,
    pub input_destination: Option<crate::steering::InputDestination>,
    pub requested_harness: Option<crate::harness::ExactHarnessRef>,
    pub attachments: Vec<crate::sdk::MessageAttachmentInput>,
    /// Durable pre-send attachment stages owned by the same Principal,
    /// Session, and client_message_id. Inline attachments remain supported for
    /// backward compatibility, but product clients should prefer these ids.
    pub staged_attachment_ids: Vec<String>,
    pub references: Vec<crate::sdk::MessageReferenceInput>,
    pub dispatch_mode: Option<MessageDispatchMode>,
    /// One-shot exact model route for the Evaluation rooted at this message.
    /// Unlike the Session binding, this value is persisted on the root Event
    /// and frozen on the resulting Activation only.
    pub model_alias: Option<String>,
    /// One-shot reasoning level persisted on the root Event and frozen on the
    /// resulting Activation without mutating the Session default.
    pub reasoning_effort: Option<String>,
    /// One-shot physical destination for the Dialogue Thread rooted at this
    /// message. Once persisted, Thread target affinity governs every
    /// continuation; later Events cannot silently redirect it.
    pub target_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageIngressErrorKind {
    InvalidArgument,
    ResourceExhausted,
    Conflict,
    Forbidden,
}

#[derive(Debug)]
pub struct MessageIngressError {
    pub kind: MessageIngressErrorKind,
    pub message: String,
}

impl MessageIngressError {
    pub(crate) fn new(kind: MessageIngressErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for MessageIngressError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MessageIngressError {}

pub(in crate::runtime) fn attachment_stage_ingress_error(
    error: crate::model_input::MessageAttachmentStageError,
) -> RuntimeError {
    use crate::model_input::MessageAttachmentStageErrorKind;
    let kind = match error.kind {
        MessageAttachmentStageErrorKind::Forbidden => MessageIngressErrorKind::Forbidden,
        MessageAttachmentStageErrorKind::Conflict => MessageIngressErrorKind::Conflict,
        MessageAttachmentStageErrorKind::ResourceExhausted => {
            MessageIngressErrorKind::ResourceExhausted
        }
        MessageAttachmentStageErrorKind::InvalidArgument
        | MessageAttachmentStageErrorKind::NotFound => MessageIngressErrorKind::InvalidArgument,
        MessageAttachmentStageErrorKind::Internal => return Box::new(error),
    };
    Box::new(MessageIngressError::new(kind, error.message))
}

pub(in crate::runtime) fn validate_client_message_id(
    value: &str,
) -> Result<(), MessageIngressError> {
    if value.is_empty() || value.len() > 128 {
        return Err(MessageIngressError::new(
            MessageIngressErrorKind::InvalidArgument,
            "client_message_id length must be 1..=128 bytes",
        ));
    }
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return Err(MessageIngressError::new(
            MessageIngressErrorKind::InvalidArgument,
            "client_message_id may contain only ASCII letters, digits, -, _, ., and :",
        ));
    }
    Ok(())
}

/// Result of restarting one failed logical DialogueTurn in place. The user
/// Event and logical Thread identity remain stable; only the physical
/// Evaluation generation advances.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DialogueTurnRetryReceipt {
    pub event_id: String,
    pub root_turn_id: String,
    pub thread_id: String,
    pub generation: u64,
    pub duplicate: bool,
}
