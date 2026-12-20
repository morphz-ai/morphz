pub(super) use super::*;
pub(super) use crate::event::TYPE_AGENT_CALL;
pub(super) use crate::response_annotations::{
    self, AnnotationKind, Protocol as ResponseAnnotationProtocol,
};
pub(super) use chrono::Utc;
pub(super) use serde_json::json;

pub(super) use crate::admission::AdmissionClass;
pub(super) use crate::config::EventWriterConfig;
pub(super) use crate::event::{
    Event, InMemoryEventBus, TYPE_INFER_REQUEST, TYPE_TOOL_OUTPUT, TYPE_USER_MESSAGE,
};
pub(super) use crate::harness::{HarnessBinding, HarnessRegistry as DomainHarnessRegistry};
pub(super) use crate::llm::{
    attachment_message, model_attachments, model_visible_message_text, segmented_model_text,
    segmented_text_message, FunctionCall, Message, ModelAttemptBinding, ModelAttemptBindingError,
    ModelFailureKind, ModelTextPart, ModelUsage, PromptTokenAccuracy, PromptTokenCount,
    ProviderContinuation, SegmentedModelText, ToolCall, ToolDefinition,
};
pub(super) use crate::memory::sqlite::SqliteStore;
pub(super) use crate::memory::{
    ActionGroupRecord, ActionGroupStatus, ActionGroupStore, ActivationStore,
    AttentionAcknowledgementRecord, ContextCapabilityBindingRecord, EventAppend, EventStore,
    NewActionGroup, NewActionGroupMember, NewAgent, NewCognitiveContext, NewObjective, NewSession,
    NewThread, NewThreadActivation, ObjectiveMutation, ObjectiveStatus, ObjectiveStore,
    ObjectiveWaitCondition, QueryFilter, RuntimeTimerStatus, SessionDirectoryStore,
    SessionMountKind, ThreadActivationRecord, ThreadActivationStatus, ThreadKind, ThreadStore,
    TimerStore, WorkerCoordinationMode,
};
pub(super) use crate::timer::{TimerDisposition, TimerEngine};

pub(super) use std::collections::{BTreeSet, HashMap, HashSet};
pub(super) use std::sync::atomic::{AtomicUsize, Ordering};
pub(super) use std::sync::Arc;
pub(super) use tempfile::TempDir;
pub(super) use tokio::sync::{Barrier, Mutex};

mod activation_fencing;
mod context_tx_recovery;
mod model_and_cache;
mod prompts_and_controls;
mod waiting_approval_replay;

pub(super) struct NeverCalledClient;

#[async_trait::async_trait]
impl crate::llm::Client for NeverCalledClient {
    async fn create_completion(
        &self,
        _messages: Vec<crate::llm::Message>,
        _tools: Vec<crate::llm::ToolDefinition>,
    ) -> Result<crate::llm::Response, Box<dyn std::error::Error + Send + Sync>> {
        Err("test client must not be called".into())
    }
}

pub(super) fn contains_cjk(text: &str) -> bool {
    text.chars().any(|character| {
        matches!(
            character,
            '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
        )
    })
}

#[derive(Default)]
pub(super) struct ContendedEventStore {
    pub(super) remaining_contention_failures: AtomicUsize,
    pub(super) committed: Mutex<Vec<Event>>,
}

pub(super) fn receipt_delta_test_observation(id: &str, sequence: u64) -> ContextObservation {
    serde_json::from_value(json!({
        "id":id,"reference":format!("@e{sequence}"),"session_id":"s","sequence":sequence,"turn":1,
        "kind":"tool_output","topic":"chat/tool_output","actor":"Runtime","timestamp":"2026-10-03T00:00:00Z",
        "preview":"KEEP_REAL_OUTPUT","truncated":false,"representation":"full","visible_chars":16,"total_chars":16,
        "retrievable":true,"protected":false,"tool_name":"read","resource":null,
        "freshness":{"latest":null,"supersedes":[],"superseded_by":[]},
        "usage":{"recall_count_total":0,"recall_count_recent":0,"last_recalled_sequence":null,"reference_count_total":0,"reference_count_recent":0,"last_referenced_sequence":null,"referenced_by_active_frames":0}
    })).unwrap()
}

#[async_trait::async_trait]
impl EventStore for ContendedEventStore {
    async fn append(&self, event: Event) -> Result<(), DynError> {
        self.append_batch(vec![EventAppend { event }]).await
    }

    async fn append_to_thread(&self, event: Event, _thread_id: &str) -> Result<(), DynError> {
        self.append_batch(vec![EventAppend { event }]).await
    }

    async fn append_batch(&self, entries: Vec<EventAppend>) -> Result<(), DynError> {
        let remaining = self.remaining_contention_failures.load(Ordering::Acquire);
        if remaining > 0 {
            self.remaining_contention_failures
                .fetch_sub(1, Ordering::AcqRel);
            return Err(std::io::Error::other(
                "error returned from database: (code: 5) database is locked",
            )
            .into());
        }
        self.committed
            .lock()
            .await
            .extend(entries.into_iter().map(|entry| entry.event));
        Ok(())
    }

    async fn query(&self, _filter: QueryFilter) -> Result<Vec<Event>, DynError> {
        Ok(self.committed.lock().await.clone())
    }

    async fn list_attention_acknowledgements(
        &self,
        _context_id: &str,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, DynError> {
        Ok(Vec::new())
    }
}

pub(super) fn named_tools(names: &[&str]) -> Vec<ToolDefinition> {
    names
        .iter()
        .map(|name| ToolDefinition {
            name: (*name).to_string(),
            description: String::new(),
            parameters: json!({"type": "object"}),
        })
        .collect()
}

pub(super) async fn group_wait_scope_fixture(
    protocol: ResponseAnnotationProtocol,
) -> (
    TempDir,
    Arc<SqliteStore>,
    crate::memory::ThreadRecord,
    ThreadActivationRecord,
) {
    let directory = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(directory.path().join("group-scope.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "group-agent".into(),
                title: "Group scope".into(),
                root_context_id: "group-context".into(),
            },
            NewCognitiveContext {
                id: "group-context".into(),
                agent_id: "group-agent".into(),
                title: "Group scope".into(),
            },
            NewSession {
                id: "group-session".into(),
                agent_id: "group-agent".into(),
                context_id: "group-context".into(),
                parent_session_id: None,
                title: "Group scope".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: protocol,
            model_alias: None,
            reasoning_effort: None,
            id: "group-owner".into(),
            agent_id: "group-agent".into(),
            context_id: "group-context".into(),
            session_id: "group-session".into(),
            initiating_principal_id: None,
            root_turn_id: "scheduled_root_group-owner".into(),
            kind: ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let event=Event::new("group-trigger".into(),"Runtime-Scheduler".into(),TYPE_TOOL_OUTPUT.into(),"chat/schedule_due".into(),json!({
        "context_id":thread.context_id,"session_id":thread.session_id,"root_turn_id":thread.root_turn_id,"text":"Actual persisted trigger"
    }).as_object().unwrap().clone());
    store.append(event.clone()).await.unwrap();
    let persisted = store
        .query(QueryFilter {
            event_id: Some(event.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "group-activation".into(),
            agent_id: thread.agent_id.clone(),
            context_id: thread.context_id.clone(),
            session_id: thread.session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: event.id,
            trigger_sequence: persisted.sequence.unwrap(),
            trigger_kind: "chat/schedule_due".into(),
            parent_activation_id: None,
            root_turn_id: thread.root_turn_id.clone(),
        })
        .await
        .unwrap();
    (directory, store, thread, activation)
}
