pub(super) use super::*;
pub(super) use crate::event::TYPE_AGENT_CALL;
pub(super) use crate::memory::sqlite::SqliteStore;
pub(super) use crate::memory::{
    ActivationStore as _, AttentionAcknowledgementRecord, ContextActivationCausalitySnapshot,
    ContextExecutionResourcesSnapshot, ContextRuntimeDirectorySnapshot,
    ContextRuntimeSchedulerSnapshot, DeliveryIngressStore as _, NewAgent, NewCognitiveContext,
    NewPrincipal, NewSession, NewThread, NewThreadActivation, NewWorkAssignment, ObjectiveStatus,
    SessionDirectoryStore as _, SessionMountKind, SessionStore, ThreadControlState, ThreadKind,
    ThreadLifecycle, ThreadStore as _, ThreadSupervision, WorkAssignmentStatus,
};
pub(super) use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
pub(super) use tempfile::TempDir;
pub(super) use tokio::sync::Barrier;

mod concurrency_and_projections;
mod encoding_and_recall;
mod transactions_and_rebase;

pub(super) struct BoundaryQueryStore {
    pub(super) inner: Arc<SqliteStore>,
    pub(super) queries: AtomicUsize,
    pub(super) fail: AtomicBool,
}

#[async_trait::async_trait]
impl EventStore for BoundaryQueryStore {
    async fn append(&self, event: Event) -> Result<(), DynError> {
        self.inner.append(event).await
    }
    async fn append_to_thread(&self, event: Event, thread_id: &str) -> Result<(), DynError> {
        self.inner.append_to_thread(event, thread_id).await
    }
    async fn append_batch(&self, entries: Vec<EventAppend>) -> Result<(), DynError> {
        self.inner.append_batch(entries).await
    }
    async fn query(&self, filter: QueryFilter) -> Result<Vec<Event>, DynError> {
        self.queries.fetch_add(1, Ordering::SeqCst);
        assert!(filter.context_id.is_some());
        assert!(!filter.event_ids.is_empty());
        assert_eq!(filter.top_k, Some(filter.event_ids.len()));
        if self.fail.load(Ordering::SeqCst) {
            return Err("synthetic boundary read failure".into());
        }
        self.inner.query(filter).await
    }
    async fn list_attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, DynError> {
        self.inner.list_attention_acknowledgements(context_id).await
    }
}

pub(super) struct CountingRuntimeSnapshotStore {
    pub(super) inner: Arc<SqliteStore>,
    pub(super) directory_requests: AtomicUsize,
    pub(super) full_mind_payloads: AtomicUsize,
}

#[async_trait::async_trait]
impl ContextRuntimeSnapshotStore for CountingRuntimeSnapshotStore {
    fn storage_backend_name(&self) -> &'static str {
        "sqlite-counting"
    }

    async fn read_context_runtime_directory_snapshot(
        &self,
        request: &ContextRuntimeDirectoryRequest,
    ) -> Result<Option<ContextRuntimeDirectorySnapshot>, DynError> {
        self.directory_requests.fetch_add(1, Ordering::SeqCst);
        let snapshot = self
            .inner
            .read_context_runtime_directory_snapshot(request)
            .await?;
        if snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot.context_state.is_some())
        {
            self.full_mind_payloads.fetch_add(1, Ordering::SeqCst);
        }
        Ok(snapshot)
    }

    async fn read_context_runtime_scheduler_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        delivery_thread_ids: &[String],
        recent_terminal_limit: usize,
        group_limit: usize,
    ) -> Result<ContextRuntimeSchedulerSnapshot, DynError> {
        self.inner
            .read_context_runtime_scheduler_snapshot(
                context_id,
                session_ids,
                delivery_thread_ids,
                recent_terminal_limit,
                group_limit,
            )
            .await
    }

    async fn read_context_activation_causality_snapshot(
        &self,
        context_id: &str,
        activation_id: &str,
        root_turn_id: &str,
        trigger_event_id: &str,
        turn_selections_scope: Option<(&str, u64, u64)>,
    ) -> Result<ContextActivationCausalitySnapshot, DynError> {
        self.inner
            .read_context_activation_causality_snapshot(
                context_id,
                activation_id,
                root_turn_id,
                trigger_event_id,
                turn_selections_scope,
            )
            .await
    }

    async fn read_context_execution_resources_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        principal_id: Option<&str>,
        target_limit: usize,
        authorization_limit: usize,
    ) -> Result<ContextExecutionResourcesSnapshot, DynError> {
        self.inner
            .read_context_execution_resources_snapshot(
                context_id,
                session_ids,
                principal_id,
                target_limit,
                authorization_limit,
            )
            .await
    }
}

pub(super) fn apply_context_mutation_plan_reference(
    current: &MindState,
    plan: &ContextMutationPlan,
) -> Result<MindState, String> {
    plan.validate_shape()?;
    if mind_state_hash(current)? != plan.expected_state_hash {
        return Err("reference plan before-hash mismatch".to_string());
    }
    let mut state = current.clone();
    for mutation in &plan.mutations {
        match mutation {
            ContextStateMutation::ReplaceMind { state: replacement } => {
                state = replacement.clone();
            }
            ContextStateMutation::Upsert { value, order } => match value {
                ContextNodeValue::Frame(frame) => {
                    if let Some(index) = state
                        .frames
                        .iter()
                        .position(|candidate| candidate.id == frame.id)
                    {
                        state.frames.remove(index);
                    }
                    let index = usize::try_from(order.unwrap_or(state.frames.len() as u64))
                        .map_err(|_| "Frame mutation order exceeds usize")?
                        .min(state.frames.len());
                    state.frames.insert(index, frame.clone());
                }
                ContextNodeValue::Relation(relation) => {
                    let logical_id = context_relation_identity(relation);
                    if let Some(index) = state
                        .relations
                        .iter()
                        .position(|candidate| context_relation_identity(candidate) == logical_id)
                    {
                        state.relations.remove(index);
                    }
                    let index = usize::try_from(order.unwrap_or(state.relations.len() as u64))
                        .map_err(|_| "Relation mutation order exceeds usize")?
                        .min(state.relations.len());
                    state.relations.insert(index, relation.clone());
                }
                ContextNodeValue::Retired(logical_id) => {
                    state.retired.insert(logical_id.clone());
                }
                ContextNodeValue::Retiring(retirement) => {
                    state
                        .retiring
                        .insert(retirement.frame_id.clone(), retirement.clone());
                }
                ContextNodeValue::Protected(logical_id) => {
                    state.protected.insert(logical_id.clone());
                }
                ContextNodeValue::Checkpoint(checkpoint) => {
                    if let Some(index) = state
                        .checkpoints
                        .iter()
                        .position(|candidate| candidate.id == checkpoint.id)
                    {
                        state.checkpoints.remove(index);
                    }
                    let index = usize::try_from(order.unwrap_or(state.checkpoints.len() as u64))
                        .map_err(|_| "Checkpoint mutation order exceeds usize")?
                        .min(state.checkpoints.len());
                    state.checkpoints.insert(index, checkpoint.clone());
                }
                ContextNodeValue::MutationClocks(clocks) => {
                    state.mutation_clocks = clocks.clone();
                }
            },
            ContextStateMutation::Remove {
                collection,
                logical_id,
            } => match collection {
                ContextCollection::Frame => {
                    state.frames.retain(|frame| frame.id != *logical_id);
                }
                ContextCollection::Relation => state
                    .relations
                    .retain(|relation| context_relation_identity(relation) != *logical_id),
                ContextCollection::Retired => {
                    state.retired.remove(logical_id);
                }
                ContextCollection::Retiring => {
                    state.retiring.remove(logical_id);
                }
                ContextCollection::Protected => {
                    state.protected.remove(logical_id);
                }
                ContextCollection::Checkpoint => {
                    state
                        .checkpoints
                        .retain(|checkpoint| checkpoint.id != *logical_id);
                }
                ContextCollection::MutationClocks => {
                    return Err("mutation clocks cannot be removed".to_string());
                }
            },
            ContextStateMutation::SetOrder {
                collection,
                logical_ids,
            } => match collection {
                ContextCollection::Frame => {
                    let mut by_id = state
                        .frames
                        .drain(..)
                        .map(|frame| (frame.id.clone(), frame))
                        .collect::<BTreeMap<_, _>>();
                    state.frames = logical_ids
                        .iter()
                        .map(|id| {
                            by_id
                                .remove(id)
                                .ok_or_else(|| format!("Frame order references missing '{id}'"))
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    if !by_id.is_empty() {
                        return Err("Frame order omitted existing identities".to_string());
                    }
                }
                ContextCollection::Relation => {
                    let mut by_id = state
                        .relations
                        .drain(..)
                        .map(|relation| (context_relation_identity(&relation), relation))
                        .collect::<BTreeMap<_, _>>();
                    state.relations = logical_ids
                        .iter()
                        .map(|id| {
                            by_id
                                .remove(id)
                                .ok_or_else(|| format!("Relation order references missing '{id}'"))
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    if !by_id.is_empty() {
                        return Err("Relation order omitted existing identities".to_string());
                    }
                }
                ContextCollection::Checkpoint => {
                    let mut by_id = state
                        .checkpoints
                        .drain(..)
                        .map(|checkpoint| (checkpoint.id.clone(), checkpoint))
                        .collect::<BTreeMap<_, _>>();
                    state.checkpoints = logical_ids
                        .iter()
                        .map(|id| {
                            by_id.remove(id).ok_or_else(|| {
                                format!("Checkpoint order references missing '{id}'")
                            })
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    if !by_id.is_empty() {
                        return Err("Checkpoint order omitted existing identities".to_string());
                    }
                }
                _ => return Err("SetOrder used on an unordered collection".to_string()),
            },
        }
    }
    state.version = plan.next_revision;
    if mind_state_hash(&state)? != plan.next_state_hash {
        return Err("reference plan after-hash mismatch".to_string());
    }
    Ok(state)
}

pub(super) fn planned_test_transaction(
    current: &MindState,
    transaction: &str,
    observation_ids: &HashSet<String>,
) -> AppliedContextTransition {
    planned_test_transaction_with_policy(
        current,
        transaction,
        observation_ids,
        FrameRetirementPolicy::legacy_immediate(),
    )
}

pub(super) fn planned_test_transaction_with_policy(
    current: &MindState,
    transaction: &str,
    observation_ids: &HashSet<String>,
    retirement_policy: FrameRetirementPolicy,
) -> AppliedContextTransition {
    let parsed = parse_transaction(transaction).unwrap();
    apply_parsed_transaction_with_policy_and_provenance_planned(
        current,
        &parsed,
        observation_ids,
        retirement_policy,
        &FrameFormationContext::default(),
        true,
    )
    .unwrap()
}

pub(super) fn assert_compiled_plan_reproduces_transition(
    context_id: &str,
    current: &MindState,
    applied: &AppliedContextTransition,
) {
    let plan_for = |mutations| ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: current.version,
        next_revision: applied.next.version,
        expected_state_hash: mind_state_hash(current).unwrap(),
        next_state_hash: mind_state_hash(&applied.next).unwrap(),
        mutations,
    };
    let plan = plan_for(applied.mutations.clone());
    assert_eq!(
        apply_context_mutation_plan_reference(current, &plan).unwrap(),
        applied.next
    );

    // Keep the old snapshot compiler only as an independent semantic
    // oracle. Production emits mutations while applying primitives; this
    // assertion prevents the new emitter and Store adapter from agreeing
    // on the same regression unnoticed.
    let oracle = plan_for(
        compile_context_state_mutations(current, &applied.next, &applied.changes).unwrap(),
    );
    assert_eq!(
        apply_context_mutation_plan_reference(current, &oracle).unwrap(),
        applied.next
    );
}

pub(super) struct AuditRaceEventStore {
    pub(super) inner: Arc<SqliteStore>,
    pub(super) inject_once: AtomicBool,
}

#[async_trait::async_trait]
impl EventStore for AuditRaceEventStore {
    async fn append(&self, event: Event) -> Result<(), DynError> {
        self.inner.append(event).await
    }

    async fn append_to_thread(&self, event: Event, thread_id: &str) -> Result<(), DynError> {
        self.inner.append_to_thread(event, thread_id).await
    }

    async fn append_batch(&self, entries: Vec<crate::memory::EventAppend>) -> Result<(), DynError> {
        self.inner.append_batch(entries).await
    }

    async fn query(&self, filter: QueryFilter) -> Result<Vec<Event>, DynError> {
        let inject = filter.context_id.as_deref() == Some("audit-race-context")
            && !self.inject_once.swap(true, Ordering::SeqCst);
        let events = self.inner.query(filter).await?;
        if inject {
            let writer = ContextEngine::new(
                Arc::clone(&self.inner) as Arc<dyn EventStore>,
                OrchestratorConfig::default(),
            )
            .with_context_store(Arc::clone(&self.inner) as Arc<dyn crate::memory::ContextStore>);
            writer
                .apply_context_transaction(
                    "audit-race-context",
                    "audit-race-writer",
                    "(context-tx (base-version 1) (create after-event-snapshot (fact concurrent)))",
                )
                .await?;
        }
        Ok(events)
    }

    async fn list_attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> Result<Vec<crate::memory::AttentionAcknowledgementRecord>, DynError> {
        self.inner.list_attention_acknowledgements(context_id).await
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

pub(super) fn observations(ids: &[&str]) -> HashSet<String> {
    ids.iter().map(|id| id.to_string()).collect()
}

pub(super) fn working_set_session(
    id: impl Into<String>,
    last_activity_at: chrono::DateTime<Utc>,
) -> SessionRecord {
    let id = id.into();
    SessionRecord {
        id: id.clone(),
        agent_id: "agent-test".to_string(),
        context_id: "context-test".to_string(),
        parent_session_id: None,
        title: id,
        status: SessionStatus::Active,
        model_alias: None,
        reasoning_effort: None,
        permission_mode: None,
        sandbox_mode: None,
        default_target_id: None,
        context_sharing: crate::memory::SessionContextSharing::Shared,
        created_at: last_activity_at,
        updated_at: last_activity_at,
        last_activity_at,
        attention_state: SessionAttentionState::Active,
        attention_revision: 0,
        attention_reason: None,
        attention_changed_at: None,
        attention_event_id: None,
    }
}
