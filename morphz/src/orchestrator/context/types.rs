use super::*;

#[derive(Debug)]
pub(in crate::orchestrator::context) struct RuntimeContextVersionConflict {
    pub(in crate::orchestrator::context) requested: u64,
    pub(in crate::orchestrator::context) current: u64,
}

impl std::fmt::Display for RuntimeContextVersionConflict {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "Context transaction base version conflict: requested {}, current {}",
            self.requested, self.current
        )
    }
}

impl std::error::Error for RuntimeContextVersionConflict {}

pub const CONTEXT_PROTOCOL_VERSION: u64 = 35;
pub(in crate::orchestrator::context) const EVENT_REFERENCE_PREFIX: &str = "@e";
pub(in crate::orchestrator::context) const FRAME_RECALL_PAGE_CHAR_BUDGET: usize = 24_000;
pub(in crate::orchestrator::context) const FRAME_RECALL_CURSOR_DOMAIN: &[u8] =
    b"morphz/frame-recall-cursor/v1\0";
pub(in crate::orchestrator::context) const SEARCH_RECALL_CURSOR_DOMAIN: &[u8] =
    b"morphz/search-recall-cursor/v1\0";

pub(in crate::orchestrator::context) fn validate_snapshot_head_event(
    snapshot: &MindSnapshotRecord,
    head: &Event,
) -> Result<(), DynError> {
    let event_context_id = head
        .payload
        .get("context_id")
        .and_then(serde_json::Value::as_str);
    if event_context_id != Some(snapshot.context_id.as_str()) {
        return Err(format!(
            "head Event '{}' of Mind Snapshot '{}' belongs to the wrong Context {:?}",
            head.id, snapshot.id, event_context_id
        )
        .into());
    }
    match (
        head.event_type.as_str(),
        head.topic.as_str(),
        head.actor.as_str(),
    ) {
        (TYPE_CONTEXT_TRANSACTION, "chat/context_tx_committed", "Agent-Context") => {
            let after_version = head
                .payload
                .get("after_version")
                .and_then(serde_json::Value::as_u64);
            let after_hash = head
                .payload
                .get("after_hash")
                .and_then(serde_json::Value::as_str);
            if after_version != Some(snapshot.revision)
                || after_hash != Some(snapshot.state_hash.as_str())
            {
                return Err(format!(
                    "Mind Snapshot '{}' is inconsistent with after_version/after_hash of head transaction '{}'",
                    snapshot.id, head.id
                )
                .into());
            }
        }
        (TYPE_CONTEXT_SEED, "runtime/context_seeded", "System-ContextSeed") => {
            let projected_hash = head
                .payload
                .get("projected_hash")
                .and_then(serde_json::Value::as_str);
            if snapshot.revision != 0 || projected_hash != Some(snapshot.state_hash.as_str()) {
                return Err(format!(
                    "Mind Snapshot '{}' is inconsistent with revision/projected_hash of seed head Event '{}'",
                    snapshot.id, head.id
                )
                .into());
            }
        }
        _ => {
            return Err(format!(
                "head Event '{}' of Mind Snapshot '{}' is not a valid Context transaction/seed anchor",
                head.id, snapshot.id
            )
            .into());
        }
    }
    Ok(())
}

pub(in crate::orchestrator::context) struct ContextOperationSpec {
    pub(in crate::orchestrator::context) name: &'static str,
    pub(in crate::orchestrator::context) syntax: &'static str,
    pub(in crate::orchestrator::context) meaning: &'static str,
}

pub(in crate::orchestrator::context) const CONTEXT_OPERATIONS: &[ContextOperationSpec] = &[
    ContextOperationSpec {
        name: "create",
        syntax: "(create ID BODY...)",
        meaning: "create a free-form frame with a stable ID; one or more BODY values are allowed and the Runtime normalizes multiple values into context-body; from is not accepted",
    },
    ContextOperationSpec {
        name: "derive",
        syntax: "(derive ID (from SOURCE_ID...) BODY...)",
        meaning: "create a lineage-aware frame from observations or frames; from immediately follows ID and one or more BODY values follow it",
    },
    ContextOperationSpec {
        name: "revise",
        syntax: "(revise ID BODY...) | (revise ID (from SOURCE_ID...) BODY...)",
        meaning: "replace the complete existing frame body with new BODY values and increment revision; this is not a partial merge, so restate old fields that must remain; optional from immediately follows ID",
    },
    ContextOperationSpec {
        name: "retire",
        syntax: "(retire ID...)",
        meaning: "remove an Observation from Context immediately; under capacity pressure, first clean up consumed Observations no longer needed. An ordinary Frame enters a cognitive-clock organizing window and releases zero tokens now. Judge Frames by semantic value, validity, and successor relations rather than size alone. A Frame with a safe successor may close immediately in the same transaction. Put rationale only in transaction-level reason",
    },
    ContextOperationSpec {
        name: "restore",
        syntax: "(restore ID...)",
        meaning: "restore a retired frame or observation",
    },
    ContextOperationSpec {
        name: "retire-session",
        syntax: "(retire-session SESSION-ID...)",
        meaning: "remove a Session mount from the automatic cognitive working set without archiving it or deleting persisted Events or Shared Mind; transaction-level reason is required, and a current or actively working Session is rejected",
    },
    ContextOperationSpec {
        name: "restore-session",
        syntax: "(restore-session SESSION-ID...)",
        meaning: "restore a Session mount as an automatic cognitive candidate; a new directed event also restores it deterministically",
    },
    ContextOperationSpec {
        name: "protect",
        syntax: "(protect ID...)",
        meaning: "protect important content from direct retirement",
    },
    ContextOperationSpec {
        name: "unprotect",
        syntax: "(unprotect ID...)",
        meaning: "remove protection; rationale belongs only in transaction-level reason",
    },
    ContextOperationSpec {
        name: "place",
        syntax: "(place FRAME first|last|(before FRAME)|(after FRAME))",
        meaning: "change a frame's attention order",
    },
    ContextOperationSpec {
        name: "relate",
        syntax: "(relate SUBJECT RELATION OBJECT)",
        meaning: "declare an Agent-defined semantic relation between two stable Context IDs; supersedes means newer information replaces older information",
    },
    ContextOperationSpec {
        name: "unrelate",
        syntax: "(unrelate SUBJECT RELATION OBJECT)",
        meaning: "remove an incorrect relation; transaction-level reason is required",
    },
    ContextOperationSpec {
        name: "checkpoint",
        syntax: "(checkpoint ID)",
        meaning: "save a complete rollback snapshot of the current Mind; the Runtime displays only snapshot metadata and does not duplicate snapshot content into Context",
    },
    ContextOperationSpec {
        name: "rollback",
        syntax: "(rollback CHECKPOINT_ID)",
        meaning: "explicitly restore frames, relations, retired, and protected from a checkpoint; transaction-level reason is required",
    },
    ContextOperationSpec {
        name: "drop-checkpoint",
        syntax: "(drop-checkpoint ID...)",
        meaning: "delete recovery points no longer needed; transaction-level reason is required",
    },
];

pub fn context_tx_tool_description() -> String {
    let operations = CONTEXT_OPERATIONS
        .iter()
        .map(|operation| operation.syntax)
        .collect::<Vec<_>>()
        .join("; ");
    format!(
        "Atomically modify your Mind Context and Session attention. transaction is a versioned S-expression: (context-tx (base-version N) (reason \"...\") OP...). Mind version is the global physical commit sequence. The Runtime tracks semantic conflict boundaries per Frame content, lifecycle target, exact relation edge, Frame order, and checkpoint identity, and automatically rebases a stale transaction when every boundary it reads or writes is unchanged. If an exact touched boundary changed, reread the latest Context and perform a semantic merge. rollback and Session-attention operations remain exact-version operations and are never rebased. Supported operations: {operations}. Context observations use deterministic short refs such as @eN. Pass refs unchanged in from/retire/restore/protect/unprotect/relate/unrelate and the Runtime resolves full Event IDs before commit. A Session ID is not an observation ref; use the original ID from session-directory. create/derive/revise accept one or more BODY values; multiple values normalize to (context-body BODY...). revise completely replaces the frame body and never partially merges it, so restate every field that must remain. create does not accept from; evidence-backed creation uses (derive ID (from SOURCE...) BODY...). Before high-risk restructuring use (checkpoint ID), restore with reason-bearing (rollback ID), and remove obsolete snapshots with (drop-checkpoint ID...). One transaction may sequence different operations and atomically includes Mind changes with retire-session/restore-session. Do not issue parallel context_tx calls to express multiple changes. reason is transaction-level and is required for retire/retire-session/unprotect/unrelate/rollback/drop-checkpoint; never place it inside operation arguments. Retiring an Observation releases its active encoding immediately; under pressure clean up consumed Observations no longer needed first. An undelivered root request of the current Activation is causally protected and cannot be retired; an independent trigger already consumed by the current Attempt may be summarized and retired in the same transaction. Retiring an ordinary Frame only enters the organizing window and releases zero tokens now. Judge by semantic value, validity, use, and relations rather than size. Prefer revise, derive, or a sources + supersedes successor; a safe successor may retire its source Frame immediately in the same transaction. Frame count alone is not a retirement reason. Retired content is not deleted and remains recallable by keyword, ID, and relation chain. Context changes are not user replies. BODY values must also follow the canonical epistemic contract: {}",
        render_context_tx_epistemic_guidance()
    )
}

pub fn context_tx_parameter_description() -> &'static str {
    "One complete S-expression Mind transaction. Sequence multiple operations in one transaction for atomic commit. create/derive/revise accept one or more BODY values; revise completely replaces the old BODY and from immediately follows ID. Follow this tool description and Context protocol for exact syntax, source discipline, and the full epistemic contract."
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::context) struct ParsedTransaction {
    pub(in crate::orchestrator::context) base_version: u64,
    pub(in crate::orchestrator::context) reason: Option<String>,
    pub(in crate::orchestrator::context) operations: Vec<SExpr>,
}

#[derive(Debug, Clone, Default)]
pub(in crate::orchestrator::context) struct ContextReferences {
    pub(in crate::orchestrator::context) alias_to_id: HashMap<String, String>,
    pub(in crate::orchestrator::context) id_to_alias: HashMap<String, String>,
}

impl ContextReferences {
    pub(in crate::orchestrator::context) fn from_events(events: &[Event]) -> Self {
        let mut references = Self::default();
        for event in events.iter().filter(|event| is_observation(event)) {
            let Some(sequence) = event.sequence else {
                continue;
            };
            let alias = format!("{EVENT_REFERENCE_PREFIX}{sequence}");
            references
                .alias_to_id
                .insert(alias.clone(), event.id.clone());
            references.id_to_alias.insert(event.id.clone(), alias);
        }
        references
    }

    pub(in crate::orchestrator::context) fn display<'a>(&'a self, id: &'a str) -> &'a str {
        self.id_to_alias.get(id).map(String::as_str).unwrap_or(id)
    }

    pub(in crate::orchestrator::context) fn observation_reference(&self, id: &str) -> Option<&str> {
        self.id_to_alias.get(id).map(String::as_str)
    }

    pub(in crate::orchestrator::context) fn resolve(
        &self,
        reference: &str,
    ) -> Result<String, String> {
        if !reference.starts_with(EVENT_REFERENCE_PREFIX) {
            return Ok(reference.to_string());
        }
        self.alias_to_id.get(reference).cloned().ok_or_else(|| {
            format!(
                "Context short reference '{}' does not exist; use a ref displayed by the current Context and do not guess or rewrite it",
                reference
            )
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextChange {
    pub operation: String,
    pub target: String,
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_effect: Option<ContextChangeTokenEffect>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextChangeTokenEffect {
    pub accounting: String,
    pub estimated_active_before: usize,
    pub estimated_active_after: usize,
    pub estimated_immediate_relief: usize,
    pub estimated_eventual_relief: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextCommit {
    pub transaction_id: String,
    pub before_version: u64,
    pub after_version: u64,
    pub reason: Option<String>,
    pub token_effect: ContextTokenEffect,
    pub changes: Vec<ContextChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextTokenEffect {
    pub accounting: String,
    pub scope: String,
    pub estimated_before: usize,
    pub estimated_after: usize,
    pub estimated_immediate_relief: usize,
    pub estimated_eventual_relief: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MindSeedReceipt {
    pub source_context_id: String,
    pub source_version: u64,
    pub target_context_id: String,
    pub snapshot_hash: String,
    pub projected_hash: String,
    pub inherited_frames: usize,
}

/// Frozen active Session projection prepared before a child Context exists.
///
/// The target Events are derived only from `session_projections`, never by
/// replaying the immutable source Events. Keeping the prepared Events here
/// also fences the child seed against concurrent retire/restore operations in
/// the parent after delegation admission.
#[derive(Debug, Clone)]
pub struct SessionProjectionSeedPlan {
    pub source_context_id: String,
    pub source_session_id: String,
    pub source_mind_version: u64,
    pub target_context_id: String,
    pub target_session_id: String,
    pub active_observations: usize,
    pub source_estimated_tokens: usize,
    pub inherited_estimated_tokens: usize,
    pub target_estimated_tokens: usize,
    pub(in crate::orchestrator::context) target_events: Vec<Event>,
    pub(in crate::orchestrator::context) protected_event_id_map: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MindProjectionAudit {
    pub context_id: String,
    pub replayed_event_revision: u64,
    pub projection_revision: Option<u64>,
    pub snapshot_revision: Option<u64>,
    pub replayed_state_hash: String,
    pub projection_hash: Option<String>,
    pub events_scanned: usize,
    pub incremental_transactions_scanned: Option<usize>,
    pub incremental_matches: Option<bool>,
    pub full_replay_micros: u64,
    pub incremental_replay_micros: Option<u64>,
    pub projection_validation_micros: u64,
    pub matches: bool,
}

/// Hot-path capacity counters for Context transactions and Context Encoding.
/// These are process-local operational metrics; persisted Events and Projections
/// remain the durable authority. The snapshot is exposed through the same
/// Scheduler read model used by the Rust SDK, CLI and HTTP API.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextCapacityMetricsSnapshot {
    pub context_transactions_total: u64,
    pub context_commits_total: u64,
    pub context_tx_conflicts_total: u64,
    pub context_tx_auto_rebases_total: u64,
    pub context_commit_latency_micros_total: u64,
    pub context_commit_latency_micros_max: u64,
    pub mind_projection_loads_total: u64,
    pub mind_projection_load_latency_micros_total: u64,
    pub mind_projection_load_latency_micros_max: u64,
    pub context_encodings_total: u64,
    pub events_scanned_total: u64,
    pub events_scanned_per_encoding_max: u64,
}

#[derive(Default)]
pub(in crate::orchestrator::context) struct ContextCapacityMetrics {
    pub(in crate::orchestrator::context) context_transactions_total: AtomicU64,
    pub(in crate::orchestrator::context) context_commits_total: AtomicU64,
    pub(in crate::orchestrator::context) context_tx_conflicts_total: AtomicU64,
    pub(in crate::orchestrator::context) context_tx_auto_rebases_total: AtomicU64,
    pub(in crate::orchestrator::context) context_commit_latency_micros_total: AtomicU64,
    pub(in crate::orchestrator::context) context_commit_latency_micros_max: AtomicU64,
    pub(in crate::orchestrator::context) mind_projection_loads_total: AtomicU64,
    pub(in crate::orchestrator::context) mind_projection_load_latency_micros_total: AtomicU64,
    pub(in crate::orchestrator::context) mind_projection_load_latency_micros_max: AtomicU64,
    pub(in crate::orchestrator::context) context_encodings_total: AtomicU64,
    pub(in crate::orchestrator::context) events_scanned_total: AtomicU64,
    pub(in crate::orchestrator::context) events_scanned_per_encoding_max: AtomicU64,
}

pub(in crate::orchestrator::context) fn record_atomic_max(target: &AtomicU64, value: u64) {
    let mut current = target.load(Ordering::Relaxed);
    while value > current {
        match target.compare_exchange_weak(current, value, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
}

impl ContextCapacityMetrics {
    pub(in crate::orchestrator::context) fn record_projection_load(&self, elapsed_micros: u64) {
        self.mind_projection_loads_total
            .fetch_add(1, Ordering::Relaxed);
        self.mind_projection_load_latency_micros_total
            .fetch_add(elapsed_micros, Ordering::Relaxed);
        record_atomic_max(
            &self.mind_projection_load_latency_micros_max,
            elapsed_micros,
        );
    }

    pub(in crate::orchestrator::context) fn record_encoding(&self, event_count: usize) {
        let event_count = u64::try_from(event_count).unwrap_or(u64::MAX);
        self.context_encodings_total.fetch_add(1, Ordering::Relaxed);
        self.events_scanned_total
            .fetch_add(event_count, Ordering::Relaxed);
        record_atomic_max(&self.events_scanned_per_encoding_max, event_count);
    }

    pub(in crate::orchestrator::context) fn snapshot(&self) -> ContextCapacityMetricsSnapshot {
        ContextCapacityMetricsSnapshot {
            context_transactions_total: self.context_transactions_total.load(Ordering::Relaxed),
            context_commits_total: self.context_commits_total.load(Ordering::Relaxed),
            context_tx_conflicts_total: self.context_tx_conflicts_total.load(Ordering::Relaxed),
            context_tx_auto_rebases_total: self
                .context_tx_auto_rebases_total
                .load(Ordering::Relaxed),
            context_commit_latency_micros_total: self
                .context_commit_latency_micros_total
                .load(Ordering::Relaxed),
            context_commit_latency_micros_max: self
                .context_commit_latency_micros_max
                .load(Ordering::Relaxed),
            mind_projection_loads_total: self.mind_projection_loads_total.load(Ordering::Relaxed),
            mind_projection_load_latency_micros_total: self
                .mind_projection_load_latency_micros_total
                .load(Ordering::Relaxed),
            mind_projection_load_latency_micros_max: self
                .mind_projection_load_latency_micros_max
                .load(Ordering::Relaxed),
            context_encodings_total: self.context_encodings_total.load(Ordering::Relaxed),
            events_scanned_total: self.events_scanned_total.load(Ordering::Relaxed),
            events_scanned_per_encoding_max: self
                .events_scanned_per_encoding_max
                .load(Ordering::Relaxed),
        }
    }
}

pub(in crate::orchestrator::context) struct SnapshotMindRecovery {
    pub(in crate::orchestrator::context) state: MindState,
    pub(in crate::orchestrator::context) snapshot_revision: u64,
    pub(in crate::orchestrator::context) transactions_replayed: usize,
    pub(in crate::orchestrator::context) head_event_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextObservation {
    /// Derived only for a verified, already visible source in an opted-in Evaluation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_annotation_receipt: Option<crate::response_annotations::AnnotationReceipt>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub io_resources: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub io_page: Option<crate::session_io::Data>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub io_limits: Option<crate::session_io::Limits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub io_message: Option<crate::session_io::Message>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub io_format_binding: Option<crate::session_io::FormatBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_io: Option<crate::session_io::AcceptedInput>,
    pub id: String,
    /// Deterministic short reference derived from Event sequence in the current Context, e.g. `@e27`.
    pub reference: String,
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_id: Option<String>,
    /// Immutable ingress choice; absent only on non-user or legacy Events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_mode: Option<crate::memory::MessageDispatchMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_destination: Option<crate::steering::InputDestination>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_disposition: Option<String>,
    pub sequence: u64,
    pub turn: usize,
    pub attempt: Option<usize>,
    pub caused_by: Option<String>,
    pub kind: String,
    pub topic: String,
    pub actor: String,
    pub timestamp: String,
    pub preview: String,
    pub truncated: bool,
    pub representation: String,
    pub visible_chars: usize,
    pub total_chars: usize,
    pub retrievable: bool,
    pub protected: bool,
    pub tool_name: Option<String>,
    #[serde(default)]
    pub tool_status: Option<String>,
    #[serde(default)]
    pub output_empty: Option<bool>,
    pub resource: Option<ContextResource>,
    pub freshness: ContextFreshness,
    pub usage: ContextUsage,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextResource {
    pub kind: String,
    pub key: String,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextFreshness {
    pub latest: Option<bool>,
    pub supersedes: Vec<String>,
    pub superseded_by: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextUsage {
    pub recall_count_total: usize,
    pub recall_count_recent: usize,
    pub last_recalled_sequence: Option<u64>,
    pub reference_count_total: usize,
    pub reference_count_recent: usize,
    pub last_referenced_sequence: Option<u64>,
    pub referenced_by_active_frames: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextPressure {
    pub level: String,
    pub estimated_tokens: usize,
    /// Measurement source such as `context-components-heuristic` or
    /// `openai-compatible-request-estimate`.
    #[serde(default = "default_context_token_source")]
    pub token_source: String,
    /// `exact`, `local-tokenizer-estimate`, `usage-calibrated-estimate`, or
    /// `heuristic-estimate`.
    #[serde(default = "default_context_token_accuracy")]
    pub token_accuracy: String,
    /// `context-components` denotes an early fallback; `full-work-prompt` covers the complete work
    /// messages and tool definitions.
    #[serde(default = "default_context_token_scope")]
    pub token_scope: String,
    #[serde(default)]
    pub token_model: Option<String>,
    pub soft_limit: usize,
    pub hard_limit: usize,
    pub maintenance_reserve: usize,
    pub active_frames: usize,
    pub active_observations: usize,
}

/// Operator-declared physical prompt capacity for the model currently selected
/// by this Runtime. It is shared with `ContextEngine` so a runtime model switch
/// changes the budget of the next Evaluation without mutating Context policy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelContextCapacity {
    pub provider: Option<String>,
    pub model: String,
    pub prompt_token_limit: usize,
    pub context_window_tokens: Option<usize>,
    pub max_output_tokens: Option<usize>,
    /// `provider-model-config` or `runtime-default`.
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextTokenBudget {
    pub context_id: String,
    pub requested_hard_token_limit: Option<u64>,
    pub effective_hard_token_limit: usize,
    pub soft_token_limit: usize,
    pub maintenance_reserve_tokens: usize,
    pub critical_token_limit: usize,
    pub token_budget_revision: u64,
    pub provider: Option<String>,
    pub model: String,
    pub physical_prompt_token_limit: usize,
    pub physical_context_window_tokens: Option<usize>,
    pub max_output_tokens: Option<usize>,
    pub capacity_source: String,
}

/// Explainable attribution of a complete Prompt. `estimated_tokens` distributes the current Prompt
/// total across components using stable local weights; it is never provider-reported billing data.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ContextAttribution {
    pub estimated_total_tokens: usize,
    pub total_weight_units: u64,
    pub weight_algorithm: String,
    pub components: Vec<ContextAttributionComponent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContextAttributionComponent {
    pub kind: String,
    pub id: String,
    pub label: String,
    pub weight_units: u64,
    pub estimated_tokens: usize,
    pub share: f64,
}

pub(in crate::orchestrator::context) fn default_context_token_source() -> String {
    "context-components-heuristic".to_string()
}

pub(in crate::orchestrator::context) fn default_context_token_accuracy() -> String {
    "heuristic-estimate".to_string()
}

pub(in crate::orchestrator::context) fn default_context_token_scope() -> String {
    "context-components".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnBudget {
    pub attempt: usize,
    pub checkpoint_interval: usize,
    pub next_checkpoint_at: usize,
    pub attempts_until_checkpoint: usize,
    pub checkpoint_due: bool,
    pub context_transactions_used: usize,
    pub context_transactions_limit: usize,
    pub context_tx_available: bool,
    /// `work` or `soft-checkpoint`. A checkpoint neither restricts tools nor forces task termination.
    pub phase: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WakeSignal {
    pub cause: String,
    pub event_id: Option<String>,
    pub tool_name: Option<String>,
    pub visible_in_inbox: bool,
}

/// The causal responsibility of one model request. This is deliberately
/// separate from the shared Mind and from other in-flight work.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActivationFocus {
    pub activation_id: String,
    /// Actual durable Thread identity, never a Session or root route alias.
    pub thread_id: Option<String>,
    pub session_id: String,
    /// Runtime-authoritative identity for this physical Evaluation. This is
    /// copied from the durable Activation route (with legacy Event fallback),
    /// not inferred from Session membership or conversational content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_id: Option<String>,
    /// Durable fact attached atomically to the first authenticated user Event
    /// for this Principal in the current Cognitive Context.
    #[serde(default)]
    pub principal_first_seen_in_context: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_encounter_id: Option<String>,
    pub root_turn_id: String,
    /// Exact immutable Event carrying the original task. This differs from
    /// `root_turn_id` for scheduled Threads, whose stable route ID is
    /// deliberately synthetic.
    pub root_event_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_input_format: Option<crate::session_io::Format>,
    pub thread_kind: String,
    pub root_kind: String,
    pub root_preview: String,
    pub trigger_event_id: String,
    pub trigger_kind: String,
    pub trigger_preview: String,
    /// Bounded causal payload used when the standard tool transcript is
    /// intentionally omitted from a critical-maintenance request.
    pub trigger_fallback_preview: Option<String>,
    /// The exact deterministic Signal batch atomically claimed by this
    /// Activation. The first entry is the primary trigger; later entries are
    /// concurrent mailbox facts that belong to the same causal Thread.
    pub signal_batch: Vec<ActivationSignalFocus>,
    /// Only an explicit Runtime route attaches an Activation to an Objective.
    /// Sharing a Session with an Objective does not create this binding.
    pub objective_id: Option<String>,
    pub objective_evaluation_id: Option<String>,
    /// Immutable ownership route. Objective supervision does not grant the
    /// current Activation authority to mutate that Objective; only the
    /// explicit `objective_id`/`objective_evaluation_id` binding above does.
    pub supervisor_kind: String,
    pub supervisor_id: Option<String>,
    /// Logical model route frozen on this physical Evaluation. It is a
    /// Runtime routing fact, not a model-authored preference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_alias: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvaluationModelPolicy {
    /// Runtime primary route used whenever an Evaluation has no override.
    pub primary: String,
    /// Complete set of routes the Agent may explicitly request. This always
    /// includes `primary`; operator-owned Session binding is a separate
    /// control-plane authority and is not constrained by this list.
    pub agent_allowed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActivationSignalFocus {
    pub event_id: String,
    pub kind: String,
    pub sequence: u64,
}

/// Read-only status of another concurrent Activation. It is context for honest
/// progress reporting, never an instruction for the current Activation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConcurrentActivationView {
    pub activation_id: String,
    pub session_id: String,
    pub root_turn_id: String,
    pub thread_kind: String,
    pub thread_id: String,
    pub status: String,
    pub root_preview: String,
    pub pending_tools: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackgroundTaskView {
    pub task_id: String,
    pub session_id: String,
    pub root_turn_id: Option<String>,
    pub status: String,
    pub command_preview: String,
    pub elapsed_secs: i64,
    pub last_output_age_secs: i64,
    pub next_wakeup_at: Option<String>,
    /// Durable `check_task_after` generation. Independent of Job revision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_generation: Option<u64>,
    /// Local-time rendering of the durable checkpoint due instant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_due_at: Option<String>,
}

pub(in crate::orchestrator::context) fn background_task_view_from_live(
    task: &BackgroundTask,
    now: DateTime<Utc>,
) -> BackgroundTaskView {
    let (command_preview, _) = preview_text(&task.cmd_str, 320);
    BackgroundTaskView {
        task_id: task.id.clone(),
        session_id: task.session_id.clone(),
        root_turn_id: task
            .causal_route
            .as_ref()
            .map(|route| route.root_turn_id.clone()),
        status: task.status.as_str().to_string(),
        command_preview,
        elapsed_secs: (now - task.started_at).num_seconds().max(0),
        last_output_age_secs: (now - task.last_output_at).num_seconds().max(0),
        next_wakeup_at: task
            .next_wakeup_at
            .map(crate::local_time::format_utc_for_local),
        checkpoint_generation: None,
        checkpoint_due_at: None,
    }
}

pub(in crate::orchestrator::context) fn background_task_view_from_job(
    job: &ExecutionJobRecord,
    live: Option<&BackgroundTask>,
    threads: &[ThreadRecord],
    now: DateTime<Utc>,
) -> BackgroundTaskView {
    let started_at = job
        .request
        .get("started_at")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc))
        .or(job.started_at)
        .unwrap_or(job.created_at);
    let command = live
        .map(|task| task.cmd_str.as_str())
        .or_else(|| {
            job.request
                .get("command")
                .and_then(serde_json::Value::as_str)
        })
        .unwrap_or("");
    let (command_preview, _) = preview_text(command, 320);
    let status = if job.cancel_requested_at.is_some() && !job.status.is_terminal() {
        "cancel_requested".to_string()
    } else {
        job.status.as_str().to_string()
    };
    let checkpoint_due_at = job
        .checkpoint_due_at
        .map(crate::local_time::format_utc_for_local);
    let root_turn_id = threads
        .iter()
        .find(|thread| thread.id == job.thread_id)
        .map(|thread| thread.root_turn_id.clone())
        .or_else(|| {
            live.and_then(|task| {
                task.causal_route
                    .as_ref()
                    .map(|route| route.root_turn_id.clone())
            })
        });
    BackgroundTaskView {
        task_id: job.id.clone(),
        session_id: job.session_id.clone(),
        root_turn_id,
        status,
        command_preview,
        elapsed_secs: (now - started_at).num_seconds().max(0),
        last_output_age_secs: live
            .map(|task| (now - task.last_output_at).num_seconds().max(0))
            .unwrap_or(0),
        next_wakeup_at: checkpoint_due_at.clone(),
        checkpoint_generation: job.checkpoint_generation,
        checkpoint_due_at,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SessionProjection {
    Full,
    MetadataOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectedSession {
    pub session: SessionRecord,
    pub projection: SessionProjection,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub principal_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_activation_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_objective_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionWorkingSetExclusions {
    pub archived: usize,
    pub retired: usize,
    /// Non-current Sessions whose conversation history is intentionally kept
    /// out of this automatic Context working set.
    pub isolated: usize,
    pub outside_window: usize,
    pub over_count: usize,
    pub token_budget: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionWorkingSetView {
    pub active_window_secs: u64,
    pub max_sessions: usize,
    pub current_session_ids: Vec<String>,
    pub full_session_ids: Vec<String>,
    pub metadata_only_session_ids: Vec<String>,
    pub excluded: SessionWorkingSetExclusions,
    pub selection: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextView {
    /// Exact immutable configuration bound to the root Thread. Absent/empty
    /// configuration preserves the legacy encoding byte for byte.
    #[serde(default, alias = "agent_rom", skip_serializing_if = "Option::is_none")]
    pub custom: Option<crate::context::ThreadCustomManifest>,
    #[serde(skip)]
    pub(in crate::orchestrator::context) compiled_custom: Option<SExpr>,
    pub context_id: String,
    /// Greatest immutable Event sequence admitted by the physical visibility
    /// snapshot used to compile the model-facing View. Sequence is append
    /// identity, not causal order.
    #[serde(default)]
    pub event_sequence_upper_bound: u64,
    /// Opaque Store visibility token captured with the Event frontier. This
    /// closes the PostgreSQL sequence-reservation/commit-order gap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_visibility_snapshot: Option<String>,
    /// Exact budget policy used to compile this projection.
    pub token_budget_policy: ContextTokenBudget,
    pub active_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_principal_id: Option<String>,
    pub parent_session_id: Option<String>,
    /// Only Full and metadata-only directory entries are materialized. The
    /// excluded population is represented by `session_working_set` counts so
    /// Prompt size does not scale with the total Session registry.
    pub sessions: Vec<ProjectedSession>,
    pub session_working_set: SessionWorkingSetView,
    pub active_activations: Vec<ThreadActivationRecord>,
    pub threads: Vec<ThreadRecord>,
    /// Open supervision barriers visible to the model. This is the same
    /// authoritative Group projection used by SDK/HTTP/Dashboard, not an
    /// inference reconstructed from chat text.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thread_groups: Vec<ThreadGroupRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thread_group_members: Vec<ThreadGroupMemberRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thread_outcomes: Vec<ThreadOutcomeRecord>,
    pub thread_signals: Vec<ThreadSignalRecord>,
    pub thread_phases: BTreeMap<String, ThreadPhase>,
    pub schedules: Vec<ScheduleRecord>,
    pub activation: Option<ActivationFocus>,
    pub concurrent_activations: Vec<ConcurrentActivationView>,
    pub background_tasks: Vec<BackgroundTaskView>,
    pub objectives: Vec<ObjectiveRecord>,
    /// Active bounded work accepted or issued by this Agent. Assignment state
    /// belongs to the shared Context rather than to whichever Session happens
    /// to carry its execution.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub work_assignments: Vec<WorkAssignmentRecord>,
    /// Compact, Runtime-authoritative index of execution environments visible
    /// to the active Principal. Detailed metadata remains discoverable through
    /// `inspect_target` instead of inflating every model request.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub execution_targets: Vec<ExecutionTargetRecord>,
    /// Runtime-authoritative access mode for the compact Target index. The
    /// model never has to infer scoped authorization from conversational
    /// history, and a scoped-but-unauthorized Target is omitted from
    /// `execution_targets` for model-facing Activations.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub execution_target_access: Vec<ExecutionTargetAccessView>,
    /// Runtime-authoritative model delegation surface for this request.
    #[serde(default)]
    pub evaluation_model_policy: EvaluationModelPolicy,
    /// Operator-bound optional Runtime capabilities projected for this exact
    /// Context. Disabled bindings remain visible only to the control plane.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capability_bindings: Vec<ContextCapabilityBindingRecord>,
    pub cognitive_clock: ContextCognitiveClock,
    pub state: MindState,
    pub observations: Vec<ContextObservation>,
    pub pressure: ContextPressure,
    #[serde(default)]
    pub attribution: ContextAttribution,
    pub turn_budget: TurnBudget,
    pub wake: WakeSignal,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sexpr: String,
    /// Cached while this view is alive so pressure re-rendering does not reload
    /// and deserialize all persisted Events a second time.
    #[serde(skip)]
    pub(in crate::orchestrator::context) references: ContextReferences,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionTargetAccessView {
    pub target_id: String,
    /// `global`, `owner_wide`, `scoped_authorized`, or `scoped_unknown`.
    pub authorization_mode: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub matching_scopes: Vec<ExecutionTargetAuthorizationScope>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FrameRecallDirection {
    #[default]
    Ancestors,
    Descendants,
    Both,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrameRecallRequest {
    pub context_id: String,
    pub frame_id: String,
    pub depth: usize,
    pub direction: FrameRecallDirection,
    pub include_bodies: bool,
    pub include_events: bool,
    pub max_nodes: usize,
    pub cursor: Option<String>,
    /// Runtime-injected physical View boundary. Operator callers may leave
    /// this empty for an explicit current-state inspection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_manifest: Option<ContextViewManifest>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecallSearchRequest {
    pub context_id: String,
    pub query: String,
    pub start_time: Option<DateTime<Utc>>,
    pub end_time: Option<DateTime<Utc>>,
    pub limit: usize,
    pub cursor: Option<String>,
    /// Runtime-injected identity of the exact Context View used for the model
    /// request that selected Recall. Control-plane callers may leave this
    /// empty to request an explicit Context-wide history search.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_manifest: Option<ContextViewManifest>,
}

/// The model-facing residency boundary for one physical request.
///
/// Visibility and residency are deliberately separate. The current default
/// visibility policy is the whole Cognitive Context (including Sessions from
/// different Principals); `resident_*` only prevents content already encoded
/// in this exact request from being injected a second time. Future explicit
/// visibility predicates must change `visibility_fingerprint` and preserve
/// the same cursor check rather than silently turning Principal identity into
/// a default isolation boundary.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextViewManifest {
    pub context_id: String,
    pub mind_version: u64,
    /// Inclusive physical Event-sequence frontier of the model request.
    /// Recall may read resident identities explicitly, but ordinary lookup
    /// may never cross this sequence or the backend visibility snapshot into
    /// facts committed after the request was constructed.
    pub event_sequence_upper_bound: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_visibility_snapshot: Option<String>,
    pub visibility_fingerprint: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resident_event_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resident_frame_ids: Vec<String>,
}

impl ContextViewManifest {
    pub fn context_wide(
        context_id: impl Into<String>,
        mind_version: u64,
        event_sequence_upper_bound: u64,
        resident_event_ids: impl IntoIterator<Item = String>,
        resident_frame_ids: impl IntoIterator<Item = String>,
    ) -> Self {
        let context_id = context_id.into();
        let mut resident_event_ids = resident_event_ids.into_iter().collect::<Vec<_>>();
        resident_event_ids.sort();
        resident_event_ids.dedup();
        let mut resident_frame_ids = resident_frame_ids.into_iter().collect::<Vec<_>>();
        resident_frame_ids.sort();
        resident_frame_ids.dedup();
        Self {
            visibility_fingerprint: recall_context_visibility_fingerprint(&context_id),
            context_id,
            mind_version,
            event_sequence_upper_bound,
            event_visibility_snapshot: None,
            resident_event_ids,
            resident_frame_ids,
        }
    }

    pub fn from_view(
        view: &ContextView,
        additionally_resident_event_ids: impl IntoIterator<Item = String>,
    ) -> Self {
        let mut resident_event_ids = view
            .observations
            .iter()
            // A preview is intentionally only partially resident and must
            // remain Recallable. `recalled-chunk` is a complete tool result
            // Event even when the original source Event has more pages.
            .filter(|observation| observation.representation != "preview")
            .map(|observation| observation.id.clone())
            .chain(additionally_resident_event_ids)
            .collect::<Vec<_>>();
        resident_event_ids.sort();
        resident_event_ids.dedup();

        let mut resident_frame_ids = view
            .state
            .frames
            .iter()
            .filter(|frame| !view.state.retired.contains(&frame.id))
            .map(|frame| frame.id.clone())
            .collect::<Vec<_>>();
        resident_frame_ids.sort();
        resident_frame_ids.dedup();

        let mut manifest = Self::context_wide(
            view.context_id.clone(),
            view.state.version,
            view.event_sequence_upper_bound,
            resident_event_ids,
            resident_frame_ids,
        );
        manifest.event_visibility_snapshot = view.event_visibility_snapshot.clone();
        manifest
    }

    pub(crate) fn validate_for_context(&self, context_id: &str) -> Result<(), DynError> {
        if self.context_id != context_id {
            return Err("Recall Context View manifest belongs to another Context".into());
        }
        if self.visibility_fingerprint != recall_context_visibility_fingerprint(context_id) {
            return Err("Recall Context View manifest has an unsupported visibility policy".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecallSearchPage {
    pub context_id: String,
    pub query: String,
    pub start_time: Option<DateTime<Utc>>,
    pub end_time: Option<DateTime<Utc>>,
    pub matches: Vec<RecallSearchHit>,
    /// Canonical model-facing Recall selector for Event hits. Observation
    /// Events use their exact `@eN` ref; other searchable Events keep
    /// their full immutable ID and must never be disguised as Observations.
    #[serde(default, skip)]
    pub event_references: BTreeMap<String, String>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FrameRecallNode {
    Frame {
        id: String,
        revision: u64,
        lifecycle: String,
        depth: usize,
        sources: Vec<String>,
        provenance: FrameIdentityProvenance,
        body: Option<String>,
    },
    Event {
        id: String,
        reference: String,
        depth: usize,
        preview: String,
        body: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub struct FrameRecallEdge {
    pub subject: String,
    pub relation: String,
    pub object: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrameRecallPage {
    pub root_frame_id: String,
    pub mind_version: u64,
    pub nodes: Vec<FrameRecallNode>,
    pub edges: Vec<FrameRecallEdge>,
    pub truncated: bool,
    pub next_cursor: Option<String>,
}

/// One domain service for model tools, the Rust SDK, CLI, HTTP and Dashboard.
/// Presentation layers must not read Recall tables or reimplement graph walks.
#[async_trait::async_trait]
pub trait ContextRecallService: Send + Sync {
    async fn search_recall(
        &self,
        request: RecallSearchRequest,
    ) -> Result<RecallSearchPage, DynError>;

    async fn recall_frame(&self, request: FrameRecallRequest) -> Result<FrameRecallPage, DynError>;

    async fn inspect_recall_index(&self, context_id: &str) -> Result<RecallIndexAudit, DynError>;

    async fn rebuild_recall_index(&self, context_id: &str) -> Result<RecallIndexAudit, DynError>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(in crate::orchestrator::context) struct FrameRecallCursor {
    pub(in crate::orchestrator::context) context_id: String,
    pub(in crate::orchestrator::context) frame_id: String,
    pub(in crate::orchestrator::context) mind_version: u64,
    pub(in crate::orchestrator::context) depth: usize,
    pub(in crate::orchestrator::context) direction: FrameRecallDirection,
    pub(in crate::orchestrator::context) include_bodies: bool,
    pub(in crate::orchestrator::context) include_events: bool,
    pub(in crate::orchestrator::context) max_nodes: usize,
    pub(in crate::orchestrator::context) offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(in crate::orchestrator::context) struct RecallSearchCursor {
    pub(in crate::orchestrator::context) context_id: String,
    pub(in crate::orchestrator::context) normalized_query: String,
    pub(in crate::orchestrator::context) start_time: Option<DateTime<Utc>>,
    pub(in crate::orchestrator::context) end_time: Option<DateTime<Utc>>,
    pub(in crate::orchestrator::context) visibility_fingerprint: String,
    /// Original inclusive request frontier. A later physical request may page
    /// this older snapshot, but it must never use a cursor from its future.
    #[serde(default)]
    pub(in crate::orchestrator::context) through_sequence: Option<u64>,
    #[serde(default)]
    pub(in crate::orchestrator::context) through_mind_version: Option<u64>,
    #[serde(default)]
    pub(in crate::orchestrator::context) event_visibility_snapshot: Option<String>,
    pub(in crate::orchestrator::context) before_sequence: u64,
}

pub(in crate::orchestrator::context) fn recall_context_visibility_fingerprint(
    context_id: &str,
) -> String {
    let mut digest = Sha256::new();
    digest.update(b"morphz/recall-visibility/context-wide/v1\0");
    digest.update(context_id.as_bytes());
    format!("v1:{:x}", digest.finalize())
}

pub(in crate::orchestrator::context) fn select_session_working_set(
    registry_sessions: &[SessionRecord],
    ready_session_ids: &[String],
    evaluation_started_at: chrono::DateTime<Utc>,
    config: &crate::config::SessionWorkingSetConfig,
    objectives: &[ObjectiveRecord],
    activations: &[ThreadActivationRecord],
) -> (Vec<ProjectedSession>, SessionWorkingSetView) {
    let ready = ready_session_ids.iter().cloned().collect::<HashSet<_>>();
    let window_seconds = i64::try_from(config.active_window.as_secs()).unwrap_or(i64::MAX);
    let cutoff = evaluation_started_at - chrono::Duration::seconds(window_seconds);
    let current_is_isolated = registry_sessions.iter().any(|session| {
        ready.contains(&session.id)
            && session.context_sharing == crate::memory::SessionContextSharing::Isolated
    });
    let mut excluded = SessionWorkingSetExclusions::default();
    let mut candidates = Vec::new();

    for session in registry_sessions {
        let is_current = ready.contains(&session.id);
        // Isolation is symmetric participation in the automatic Session
        // working set. An isolated current Session neither publishes its
        // history nor consumes histories from shared siblings. Shared Mind,
        // Agent-level work and explicit Recall remain Context-scoped.
        if !is_current
            && (current_is_isolated
                || session.context_sharing == crate::memory::SessionContextSharing::Isolated)
        {
            excluded.isolated += 1;
            continue;
        }
        if session.status == SessionStatus::Archived && !is_current {
            excluded.archived += 1;
            continue;
        }
        if session.attention_state == SessionAttentionState::Retired && !is_current {
            excluded.retired += 1;
            continue;
        }
        if session.last_activity_at < cutoff && !is_current {
            excluded.outside_window += 1;
            continue;
        }
        candidates.push(session.clone());
    }

    candidates.sort_by(|left, right| {
        let left_ready = ready.contains(&left.id);
        let right_ready = ready.contains(&right.id);
        right_ready
            .cmp(&left_ready)
            .then_with(|| right.last_activity_at.cmp(&left.last_activity_at))
            .then_with(|| left.id.cmp(&right.id))
    });
    let full_limit = config.max_sessions.max(1).max(ready.len());
    if candidates.len() > full_limit {
        excluded.over_count = candidates.len() - full_limit;
        candidates.truncate(full_limit);
    }
    let full_ids = candidates
        .iter()
        .map(|session| session.id.clone())
        .collect::<HashSet<_>>();

    let mut work_by_session = HashMap::<String, Vec<String>>::new();
    for item in activations.iter().filter(|item| !item.status.is_terminal()) {
        work_by_session
            .entry(item.session_id.clone())
            .or_default()
            .push(item.id.clone());
    }
    let mut objectives_by_session = HashMap::<String, Vec<String>>::new();
    for objective in objectives
        .iter()
        .filter(|objective| !objective.status.is_terminal())
    {
        objectives_by_session
            .entry(objective.coordinator_session_id.clone())
            .or_default()
            .push(objective.id.clone());
    }

    let mut projected = candidates
        .into_iter()
        .map(|session| ProjectedSession {
            active_activation_ids: work_by_session.remove(&session.id).unwrap_or_default(),
            active_objective_ids: objectives_by_session
                .remove(&session.id)
                .unwrap_or_default(),
            session,
            projection: SessionProjection::Full,
            principal_ids: Vec::new(),
        })
        .collect::<Vec<_>>();
    for session in registry_sessions {
        if full_ids.contains(&session.id) {
            continue;
        }
        if !ready.contains(&session.id)
            && (current_is_isolated
                || session.context_sharing == crate::memory::SessionContextSharing::Isolated)
        {
            continue;
        }
        let active_activation_ids = work_by_session.remove(&session.id).unwrap_or_default();
        let active_objective_ids = objectives_by_session
            .remove(&session.id)
            .unwrap_or_default();
        if active_activation_ids.is_empty() && active_objective_ids.is_empty() {
            continue;
        }
        projected.push(ProjectedSession {
            session: session.clone(),
            projection: SessionProjection::MetadataOnly,
            principal_ids: Vec::new(),
            active_activation_ids,
            active_objective_ids,
        });
    }
    let full_session_ids = projected
        .iter()
        .filter(|entry| entry.projection == SessionProjection::Full)
        .map(|entry| entry.session.id.clone())
        .collect::<Vec<_>>();
    let metadata_only_session_ids = projected
        .iter()
        .filter(|entry| entry.projection == SessionProjection::MetadataOnly)
        .map(|entry| entry.session.id.clone())
        .collect::<Vec<_>>();
    (
        projected,
        SessionWorkingSetView {
            active_window_secs: config.active_window.as_secs(),
            max_sessions: config.max_sessions.max(1),
            current_session_ids: ready_session_ids.to_vec(),
            full_session_ids,
            metadata_only_session_ids,
            excluded,
            selection: "current first; isolated current sessions consume only current histories; otherwise exclude isolated sources; then last_activity desc; session_id tie-break".to_string(),
        },
    )
}
