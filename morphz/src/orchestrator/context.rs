pub(in crate::orchestrator::context) use crate::config::OrchestratorConfig;
pub use crate::context_state::{
    ContextFrame, ContextMutationClocks, ContextRelation, FrameIdentityProvenance,
    FrameProvenanceState, FrameRetirement, MindCheckpoint, MindState,
};
pub(in crate::orchestrator::context) use crate::context_store::{
    relation_logical_id, ContextCollection, ContextMutationPlan, ContextNodeValue,
    ContextStateCommit, ContextStateCommitment, ContextStateMutation, ContextStateRecord,
};
pub(in crate::orchestrator::context) use crate::event::{
    Event, TYPE_CONTEXT_SEED, TYPE_CONTEXT_TRANSACTION, TYPE_INFER_REQUEST, TYPE_RUNTIME_WAKE,
    TYPE_SESSION_SIGNAL, TYPE_TOOL_OUTPUT, TYPE_USER_MESSAGE,
};
pub(in crate::orchestrator::context) use crate::llm::{
    model_visible_message_text, ModelAttemptBinding,
};
pub(in crate::orchestrator::context) use crate::memory::{
    CognitiveClockStore, ContextCapabilityBindingRecord, ContextCapabilityBindingStore,
    ContextCognitiveClock, ContextRuntimeDirectoryRequest, ContextRuntimeSessionFilter,
    ContextRuntimeSnapshotStore, ContextStore, DeliveryStatus, EventAppend, EventStore,
    ExecutionJobFilter, ExecutionJobRecord, ExecutionJobStore, ExecutionTargetAuthorizationFilter,
    ExecutionTargetAuthorizationRecord, ExecutionTargetAuthorizationScope,
    ExecutionTargetAuthorizationStatus, ExecutionTargetAuthorizationStore, ExecutionTargetFilter,
    ExecutionTargetRecord, ExecutionTargetStore, MindSnapshotRecord, ObjectiveRecord,
    ObjectiveStore, QueryFilter, RecallDocument, RecallDocumentKind, RecallDocumentSearchRequest,
    RecallIndexAudit, RecallProjectionStore, RecallSearchHit, ScheduleRecord, ScheduleStatus,
    SessionAttentionState, SessionAttentionUpdate, SessionProjectionMutation,
    SessionProjectionStore, SessionRecord, SessionStatus, SessionStore, ThreadActivationRecord,
    ThreadGroupMemberRecord, ThreadGroupRecord, ThreadOutcomeRecord, ThreadPhase, ThreadRecord,
    ThreadSignalRecord, ThreadSignalStatus, WorkAssignmentRecord, WorkAssignmentStore,
    WorkerCoordinationMode,
};
pub(in crate::orchestrator::context) use crate::objective::OBJECTIVE_CONTINUATION_INSTRUCTION;
#[allow(unused_imports)]
pub(in crate::orchestrator::context) use crate::orchestrator::context_contract::{
    ContractClause, EPISTEMIC_CONTRACT, EPISTEMIC_CONTRACT_NAME, REALITY_CONTRACT,
    REALITY_CONTRACT_NAME,
};
pub(in crate::orchestrator::context) use crate::sexpr::{parse, SExpr};
pub(in crate::orchestrator::context) use crate::tool::{
    active_background_task_count, get_tasks_map, BackgroundTask,
};
pub(in crate::orchestrator::context) use chrono::{DateTime, Utc};
pub(in crate::orchestrator::context) use dashmap::DashMap;
pub(in crate::orchestrator::context) use serde::{Deserialize, Serialize};
pub(in crate::orchestrator::context) use serde_json::json;
pub(in crate::orchestrator::context) use sha2::{Digest, Sha256};
pub(in crate::orchestrator::context) use std::collections::{
    BTreeMap, BTreeSet, HashMap, HashSet, VecDeque,
};
pub(in crate::orchestrator::context) use std::io::{self, Write};
pub(in crate::orchestrator::context) use std::sync::atomic::{AtomicU64, Ordering};
pub(in crate::orchestrator::context) use std::sync::{Arc, RwLock, Weak};
pub(in crate::orchestrator::context) use std::time::Instant;
pub(in crate::orchestrator::context) use tokio::sync::{Mutex, OwnedMutexGuard};

pub(in crate::orchestrator::context) type DynError = Box<dyn std::error::Error + Send + Sync>;

mod attribution;
pub(crate) mod cognitive_version;
mod encoding;
pub(super) use encoding::{owned_image_step, UserTextPage};
mod engine_core;
mod exec_receipt;
pub(crate) mod file_commit;
mod hash_and_recall;
mod read_receipt;
mod recall_service;
mod render;
mod replay_and_focus;
mod space;
mod table;
pub(crate) mod tool_budget;
mod transaction;
mod types;

pub use self::attribution::attribute_prompt_components;
#[cfg(test)]
pub(crate) use self::hash_and_recall::mind_state_hash_v20;
pub(crate) use self::hash_and_recall::{
    all_frame_recall_documents, append_frame_recall_relation, finish_frame_recall_document,
    frame_recall_text, mind_state_hash, mind_state_hash_matches,
};
pub(crate) use self::render::{
    render_chat_protocol, render_context_delta_observation, render_session_io_definitions,
    render_session_io_definitions_excluding,
};
pub use self::types::{
    context_tx_parameter_description, context_tx_tool_description, ActivationFocus,
    ActivationSignalFocus, BackgroundTaskView, ConcurrentActivationView, ContextAttribution,
    ContextAttributionComponent, ContextCapacityMetricsSnapshot, ContextChange,
    ContextChangeTokenEffect, ContextCommit, ContextFreshness, ContextObservation, ContextPressure,
    ContextRecallService, ContextResource, ContextTokenBudget, ContextTokenEffect, ContextUsage,
    ContextView, ContextViewManifest, EvaluationModelPolicy, ExecutionTargetAccessView,
    FrameRecallDirection, FrameRecallEdge, FrameRecallNode, FrameRecallPage, FrameRecallRequest,
    MindProjectionAudit, MindSeedReceipt, ModelContextCapacity, ProjectedSession, RecallSearchPage,
    RecallSearchRequest, SessionProjection, SessionProjectionSeedPlan, SessionWorkingSetExclusions,
    SessionWorkingSetView, TurnBudget, WakeSignal, CONTEXT_PROTOCOL_VERSION,
};

pub(in crate::orchestrator::context) use self::attribution::{
    as_atom, as_list, atom, atom_at, attach_context_change_token_effects, canonical_body, change,
    context_transaction_token_effect, ensure_known, ensure_sources_exist, ensure_unknown,
    estimate_active_mind_tokens, estimate_observation_event_tokens, expect_head, list, pair,
    parse_sources, require_len, require_min_len, validated_id,
};
pub(in crate::orchestrator::context) use self::hash_and_recall::{
    changed_frame_recall_documents, hex_decode, hex_encode, mind_state_hash_matches_legacy,
    project_mind_seed, recall_cursor_integrity,
};
#[cfg(test)]
pub(in crate::orchestrator::context) use self::hash_and_recall::{
    mind_state_hash_v21, mind_state_hash_v34,
};
pub(in crate::orchestrator::context) use self::render::{
    annotation_receipt_owner_matches, annotation_receipt_source_matches, derive_thread_phase,
    execution_target_access_view, place_frame, pressure_for, render_context_for_tools,
    render_inbox_observation, turn_budget_for, wake_for, wake_for_event, ContextRenderInput,
};
#[cfg(test)]
pub(in crate::orchestrator::context) use self::render::{
    delivered_thread_result_has_durable_replacement, render_cognitive_capabilities, render_context,
    render_current_activation, render_evaluation_directive, render_observation_state,
    render_protocol, render_thread_scheduler,
};
#[cfg(test)]
pub(in crate::orchestrator::context) use self::replay_and_focus::dialogue_input_batch_preview;
pub(in crate::orchestrator::context) use self::replay_and_focus::{
    activation_focus, activation_thread_kind, active_frame_representation,
    bounded_maintenance_preview, concurrent_activation_view, context_wide_observation_allowed,
    estimate_text_tokens, event_principal, event_session, event_text,
    event_visible_at_causal_frontier, is_full_recall_chunk, is_observation, load_mind_from_events,
    observation_ids, observation_origins, preview_text, replay_context_transaction_event,
    text_weight_units,
};
#[cfg(test)]
pub(in crate::orchestrator::context) use self::transaction::{
    apply_parsed_transaction, apply_parsed_transaction_with_policy,
    compile_context_state_mutations, context_relation_identity, relation_mutation_key,
    AppliedContextTransition,
};
pub(in crate::orchestrator::context) use self::transaction::{
    apply_parsed_transaction_with_policy_and_provenance,
    apply_parsed_transaction_with_policy_and_provenance_planned, existing_context_commit,
    observation_metadata, parse_transaction, rebase_stale_context_transaction,
    reject_causally_protected_retirements, render_parsed_transaction,
    resolve_transaction_references, transaction_reference_candidates, ContextSourceOrigin,
    FrameFormationContext, FrameRetirementPolicy, ObservationMetadata,
};
pub(in crate::orchestrator::context) use self::types::{
    background_task_view_from_job, background_task_view_from_live, default_context_token_accuracy,
    default_context_token_scope, default_context_token_source,
    recall_context_visibility_fingerprint, record_atomic_max, select_session_working_set,
    validate_snapshot_head_event, ContextCapacityMetrics, ContextReferences, FrameRecallCursor,
    ParsedTransaction, RecallSearchCursor, RuntimeContextVersionConflict, SnapshotMindRecovery,
    CONTEXT_OPERATIONS, EVENT_REFERENCE_PREFIX, FRAME_RECALL_CURSOR_DOMAIN,
    FRAME_RECALL_PAGE_CHAR_BUDGET, SEARCH_RECALL_CURSOR_DOMAIN,
};

/// Sole state entry point for Agent-Owned Context v1.
///
/// Context transactions are validated, committed, and persisted as Events under each
/// Cognitive Context's mutex. The Orchestrator and `context_tx` tool share the same instance.
pub struct ContextEngine {
    pub(crate) tool_guidance: std::sync::OnceLock<crate::orchestrator::tool_guidance::ToolGuidance>,
    pub(crate) versions: Option<Arc<cognitive_version::Versions>>,
    pub(crate) fork_dispatch:
        std::sync::OnceLock<Weak<crate::orchestrator::orchestrator::Orchestrator>>,
    pub(in crate::orchestrator::context) typed_chat: bool,
    pub(in crate::orchestrator::context) capture_local_time:
        fn() -> crate::local_time::LocalTimeSnapshot,
    pub(in crate::orchestrator::context) store: Arc<dyn EventStore>,
    pub(in crate::orchestrator::context) session_store: Option<Arc<dyn SessionStore>>,
    pub(in crate::orchestrator::context) context_store: Option<Arc<dyn ContextStore>>,
    pub(in crate::orchestrator::context) session_projection_store:
        Option<Arc<dyn SessionProjectionStore>>,
    pub(in crate::orchestrator::context) recall_projection_store:
        Option<Arc<dyn RecallProjectionStore>>,
    pub(in crate::orchestrator::context) cognitive_clock_store:
        Option<Arc<dyn CognitiveClockStore>>,
    pub(in crate::orchestrator::context) objective_store: Option<Arc<dyn ObjectiveStore>>,
    pub(in crate::orchestrator::context) work_assignment_store:
        Option<Arc<dyn WorkAssignmentStore>>,
    pub(in crate::orchestrator::context) capability_binding_store:
        Option<Arc<dyn ContextCapabilityBindingStore>>,
    pub(in crate::orchestrator::context) runtime_snapshot_store:
        Option<Arc<dyn ContextRuntimeSnapshotStore>>,
    pub(in crate::orchestrator::context) execution_job_store: Option<Arc<dyn ExecutionJobStore>>,
    pub(in crate::orchestrator::context) execution_target_store:
        Option<Arc<dyn ExecutionTargetStore>>,
    pub(in crate::orchestrator::context) execution_target_authorization_store:
        Option<Arc<dyn ExecutionTargetAuthorizationStore>>,
    pub(in crate::orchestrator::context) worker_coordination_mode: WorkerCoordinationMode,
    pub(in crate::orchestrator::context) principal_first_seen_cues: bool,
    pub(in crate::orchestrator::context) config: OrchestratorConfig,
    pub(in crate::orchestrator::context) model_context_capacity: Arc<RwLock<ModelContextCapacity>>,
    pub(in crate::orchestrator::context) model_context_capacities:
        Arc<RwLock<HashMap<String, ModelContextCapacity>>>,
    pub(in crate::orchestrator::context) evaluation_model_policy:
        Arc<RwLock<EvaluationModelPolicy>>,
    pub(in crate::orchestrator::context) task_model_capabilities:
        RwLock<HashMap<String, Vec<String>>>,
    pub(in crate::orchestrator::context) context_locks: DashMap<String, Weak<Mutex<()>>>,
    pub(in crate::orchestrator::context) context_state_cache: Arc<RwLock<ContextStateCache>>,
    pub(in crate::orchestrator::context) capacity_metrics: ContextCapacityMetrics,
    pub(in crate::orchestrator::context) observability: Arc<crate::observability::Observability>,
}

#[derive(Clone)]
pub(in crate::orchestrator::context) struct CachedContextState {
    // SQLite's immutable event addresses, evicted with this exact Mind. A
    // PostgreSQL visibility snapshot must always be checked afresh.
    source_sequences: Arc<tokio::sync::OnceCell<HashMap<String, u64>>>,
    pub(in crate::orchestrator::context) state: Arc<MindState>,
    pub(in crate::orchestrator::context) state_hash: Option<String>,
    // Kept together with the exact immutable Mind that produced these roots.
    // Never reconstruct an expected hash from a caller-supplied mutation list.
    commitment: Option<Arc<ContextStateCommitment>>,
}

impl CachedContextState {
    fn unverified(state: MindState) -> Self {
        Self {
            source_sequences: Default::default(),
            state: Arc::new(state),
            state_hash: None,
            commitment: None,
        }
    }

    fn committed(state: MindState, proof: ContextStateCommitment) -> Self {
        Self {
            source_sequences: Default::default(),
            state: Arc::new(state),
            state_hash: Some(proof.state_hash().to_owned()),
            commitment: Some(Arc::new(proof)),
        }
    }
}

/// Small in-process working set for already validated authoritative Context
/// states. The durable Store remains the source of truth. Exclusive workers
/// may read it directly; shared workers may use an entry only as a candidate
/// behind a database revision fence.
pub(in crate::orchestrator::context) struct ContextStateCache {
    pub(in crate::orchestrator::context) capacity: usize,
    pub(in crate::orchestrator::context) entries: HashMap<String, CachedContextState>,
    pub(in crate::orchestrator::context) least_to_most_recent: VecDeque<String>,
}

impl ContextStateCache {
    pub(in crate::orchestrator::context) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: HashMap::new(),
            least_to_most_recent: VecDeque::new(),
        }
    }

    #[cfg(test)]
    pub(in crate::orchestrator::context) fn get(
        &mut self,
        context_id: &str,
    ) -> Option<Arc<MindState>> {
        self.get_entry(context_id).map(|entry| entry.state)
    }

    pub(in crate::orchestrator::context) fn get_entry(
        &mut self,
        context_id: &str,
    ) -> Option<CachedContextState> {
        let entry = self.entries.get(context_id)?.clone();
        self.least_to_most_recent
            .retain(|candidate| candidate != context_id);
        self.least_to_most_recent.push_back(context_id.to_string());
        Some(entry)
    }

    #[cfg(test)]
    pub(in crate::orchestrator::context) fn insert(
        &mut self,
        context_id: String,
        state: MindState,
    ) {
        self.insert_entry(context_id, CachedContextState::unverified(state));
    }

    fn insert_entry(&mut self, context_id: String, entry: CachedContextState) {
        if self.capacity == 0 {
            return;
        }
        if let Some(current) = self.entries.get(&context_id) {
            if current.state.version > entry.state.version {
                // A cold Store read may have overlapped a successful local
                // commit. Never let that older read replace the state installed
                // by the committing writer.
                return;
            }
            if current.state.version == entry.state.version
                && current.state_hash.is_some()
                && entry.state_hash.is_none()
            {
                return;
            }
        }
        self.entries.insert(context_id.clone(), entry);
        self.least_to_most_recent
            .retain(|candidate| candidate != &context_id);
        self.least_to_most_recent.push_back(context_id);
        while self.entries.len() > self.capacity {
            let Some(evicted) = self.least_to_most_recent.pop_front() else {
                break;
            };
            self.entries.remove(&evicted);
        }
    }

    pub(in crate::orchestrator::context) fn clear(&mut self) {
        self.entries.clear();
        self.least_to_most_recent.clear();
    }

    pub(in crate::orchestrator::context) fn remove(&mut self, context_id: &str) {
        self.entries.remove(context_id);
        self.least_to_most_recent
            .retain(|candidate| candidate != context_id);
    }
}

#[derive(Clone, Copy)]
pub(in crate::orchestrator::context) struct ContextEncodingBuildOptions<'a> {
    pub(in crate::orchestrator::context) activation_record: Option<&'a ThreadActivationRecord>,
    pub(in crate::orchestrator::context) evaluation_model_alias: Option<&'a str>,
    pub(in crate::orchestrator::context) objective_evaluation_binding: Option<(&'a str, &'a str)>,
    pub(in crate::orchestrator::context) include_encoding: bool,
    pub(in crate::orchestrator::context) input_context: Option<&'a SelectedInputContext>,
}

/// Caller-requested model projection resolved from the accepted input and
/// its Runtime-authored causal route. This does not edit Mind or history.
pub(crate) struct SelectedInputContext {
    pub(crate) frame_ids: Vec<String>,
    pub(crate) events: Vec<Event>,
}

impl SelectedInputContext {
    pub(in crate::orchestrator::context) fn select_mind(
        &self,
        state: &mut MindState,
    ) -> Result<(), DynError> {
        let allowed = self
            .frame_ids
            .iter()
            .map(String::as_str)
            .collect::<HashSet<_>>();
        state
            .frames
            .retain(|frame| allowed.contains(frame.id.as_str()));
        state.relations.retain(|relation| {
            allowed.contains(relation.subject.as_str())
                && allowed.contains(relation.object.as_str())
        });
        state.retired.retain(|id| allowed.contains(id.as_str()));
        state.retiring.retain(|id, _| allowed.contains(id.as_str()));
        state.protected.retain(|id| allowed.contains(id.as_str()));
        state.checkpoints.clear();
        state.mutation_clocks = Default::default();
        if state
            .frames
            .iter()
            .map(|frame| frame.body.len())
            .sum::<usize>()
            > 64 * 1024
        {
            return Err("Selected input context exceeds the Mind body budget".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
pub(in crate::orchestrator::context) struct ContextTransactionAuthority<'a> {
    pub(in crate::orchestrator::context) acting_principal_id: Option<&'a str>,
    pub(in crate::orchestrator::context) allow_runtime_lifecycle_ops: bool,
    pub(in crate::orchestrator::context) require_exact_base_version: bool,
    pub(in crate::orchestrator::context) causally_protected_ids: &'a BTreeSet<String>,
    pub(in crate::orchestrator::context) transaction_id: Option<&'a str>,
    pub(in crate::orchestrator::context) attribution: Option<ModelTransactionScope<'a>>,
}

#[derive(Clone, Copy)]
pub(crate) struct ModelTransactionScope<'a> {
    pub(crate) attribution: &'a ContextTransactionAttribution,
    pub(crate) view_manifest: Option<&'a ContextViewManifest>,
}

/// Runtime-owned causal identity attached to one model-authored Context
/// transaction. These fields are audit facts, not model-supplied arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ContextTransactionAttribution {
    pub model_attempt_id: Option<String>,
    pub model_binding: Option<ModelAttemptBinding>,
    pub thread_id: Option<String>,
    pub activation_id: Option<String>,
    pub root_turn_id: Option<String>,
    pub trigger_event_id: Option<String>,
    pub trigger_sequence: Option<u64>,
    pub context_snapshot_version: Option<u64>,
}

pub(in crate::orchestrator::context) struct ContextLockGuard<'a> {
    pub(in crate::orchestrator::context) registry: &'a DashMap<String, Weak<Mutex<()>>>,
    pub(in crate::orchestrator::context) context_id: String,
    pub(in crate::orchestrator::context) lock: Arc<Mutex<()>>,
    pub(in crate::orchestrator::context) guard: Option<OwnedMutexGuard<()>>,
}

impl Drop for ContextLockGuard<'_> {
    fn drop(&mut self) {
        // Unlock before removing the registry entry. Otherwise a concurrent
        // caller could create a second mutex while this guard still owns the
        // first one, violating per-Context serialization.
        drop(self.guard.take());
        if let dashmap::mapref::entry::Entry::Occupied(entry) =
            self.registry.entry(self.context_id.clone())
        {
            let same_lock = Weak::ptr_eq(entry.get(), &Arc::downgrade(&self.lock));
            if same_lock && Arc::strong_count(&self.lock) == 1 {
                entry.remove();
            }
        }
    }
}

#[cfg(test)]
mod tests;
