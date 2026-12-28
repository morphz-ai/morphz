use super::*;
use crate::memory::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

pub struct SessionFileSourceScope<'a> {
    pub context_id: &'a str,
    pub session_id: &'a str,
    pub agent_id: &'a str,
    pub principal_id: &'a str,
    pub include_legacy_principal: bool,
    pub thread_id: Option<&'a str>,
    pub root_turn_id: Option<&'a str>,
}

/// Durable Signal/Activation scheduler boundary. This owns runnable work and
/// its lease-fenced outcome, not product-level Session metadata.
#[async_trait::async_trait]
pub trait ActivationStore: Send + Sync {
    async fn thread_generation_activation_page(
        &self,
        _context: &str,
        _root: &str,
        _generation: u64,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<product_page::CursorPage<ThreadActivationRecord>, product_page::Error> {
        Err("generation Activation pages are unsupported by this Store".into())
    }

    async fn active_attempt_page(
        &self,
        _context: &str,
        _session: &str,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::product_page::ActiveAttemptRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("indexed active attempt page is not implemented".into())
    }

    async fn active_activation_page(
        &self,
        _context: &str,
        _session: Option<&str>,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<ThreadActivationRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("indexed activation page is not implemented".into())
    }

    /// Atomically append a Context transaction event and update all affected
    /// Session mount attention rows.
    async fn commit_context_transaction(
        &self,
        event: &crate::event::Event,
        attention_updates: &[SessionAttentionUpdate],
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically persists a scheduler Signal and, when this Thread has no
    /// queued/running Activation, claims the oldest bounded pending batch into
    /// one new Activation. `None` means the Signal is safely pending behind an
    /// Activation that already owns the Thread.
    async fn claim_thread_signal_batch(
        &self,
        signal: NewThreadSignal,
        activation: NewThreadActivation,
        max_signals: usize,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Same durable mutation as `claim_thread_signal_batch`, with bounded
    /// execution-path telemetry for latency diagnosis. Backends without a
    /// specialized path inherit this compatibility implementation.
    async fn claim_thread_signal_batch_observed(
        &self,
        signal: NewThreadSignal,
        activation: NewThreadActivation,
        max_signals: usize,
    ) -> Result<ThreadSignalBatchClaim, Box<dyn std::error::Error + Send + Sync>> {
        Ok(ThreadSignalBatchClaim {
            activation: self
                .claim_thread_signal_batch(signal, activation, max_signals)
                .await?,
            execution_path: "store_general".to_string(),
            fresh_activation: false,
        })
    }
    async fn list_context_thread_signals(
        &self,
        context_id: &str,
        status: Option<ThreadSignalStatus>,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Current input ownership through the unique Event index, including a
    /// Signal moved by interrupt admission. Never scan the Context history.
    async fn thread_signal_for_event(
        &self,
        _context_id: &str,
        _event_id: &str,
    ) -> Result<Option<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("Indexed input Signal reads are not supported by this store".into())
    }
    async fn list_context_thread_signals_bounded(
        &self,
        _context_id: &str,
        _status: Option<ThreadSignalStatus>,
        _limit: usize,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err(
            "indexed bounded list_context_thread_signals_bounded is not implemented by this store"
                .into(),
        )
    }
    async fn count_context_activation_authority(
        &self,
        context_id: &str,
    ) -> Result<ActivationContextCounts, Box<dyn std::error::Error + Send + Sync>> {
        let _ = context_id;
        Err(
            "indexed bounded count_context_activation_authority is not implemented by this store"
                .into(),
        )
    }
    async fn has_active_thread_activation_for_session(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, session_id);
        Err("indexed bounded has_active_thread_activation_for_session is not implemented by this store".into())
    }
    /// Bounded cross-Context recovery view for mailbox work which has no
    /// queued/running Activation owner. Immediate EventBus dispatch remains
    /// the normal path; this query closes transient handler failures and
    /// cross-process commit-before-notify windows while the Runtime stays up.
    async fn list_runnable_pending_thread_signals(
        &self,
        _limit: usize,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(Vec::new())
    }
    /// Waits until durable mailbox work may have become runnable. PostgreSQL
    /// overrides this with a commit-visible database notification so a Signal
    /// created by another Runtime process wakes this worker immediately. The
    /// timeout is deliberately retained as a recovery fallback: notifications
    /// accelerate discovery but never become scheduler authority.
    async fn wait_for_thread_signal_change(&self, timeout: std::time::Duration) {
        tokio::time::sleep(timeout).await;
    }
    /// Batch mailbox projection for an already selected Thread aggregate.
    /// Store implementations should override this with one indexed query;
    /// the default preserves compatibility for test stores.
    async fn list_context_thread_signals_for_threads(
        &self,
        context_id: &str,
        thread_ids: &[String],
        status: Option<ThreadSignalStatus>,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        Ok(self
            .list_context_thread_signals(context_id, status)
            .await?
            .into_iter()
            .filter(|signal| thread_ids.contains(&signal.thread_id))
            .collect())
    }
    /// Exact host title-revision witnesses for a bounded authorized source
    /// page. Unlike the general mailbox projection, durable implementations
    /// never materialize the whole Thread Signal history for this read.
    async fn list_annotation_revision_signals(
        &self,
        context_id: &str,
        thread_ids: &[String],
        event_ids: &[String],
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() || event_ids.is_empty() {
            return Ok(Vec::new());
        }
        Ok(self
            .list_context_thread_signals_for_threads(context_id, thread_ids, None)
            .await?
            .into_iter()
            .filter(|signal| event_ids.contains(&signal.event_id))
            .collect())
    }
    async fn list_activation_signals(
        &self,
        activation_id: &str,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bounded Signal heads (64 per selected Activation). Full causal history
    /// is an independent reader-owned cursor page, never implied by a parent.
    async fn list_activation_signals_for_activations(
        &self,
        _activation_ids: &[String],
    ) -> Result<Vec<(String, ThreadSignalRecord)>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed bounded list_activation_signals_for_activations is not implemented by this store".into())
    }
    /// Atomically transfers responsibility for the selected pending mailbox
    /// Signals to one running Activation. Event IDs without a Thread Signal
    /// are ignored because non-waking Tool Outputs are semantic observations,
    /// not scheduler work. A Signal already owned by this Activation is an
    /// idempotent success; ownership by another Activation is a conflict.
    ///
    /// This is the authoritative model-input boundary. Diagnostics may report
    /// which inputs were visible, but scheduler correctness must depend only
    /// on `thread_signals` and `activation_signals`.
    async fn bind_activation_input_signals(
        &self,
        activation_id: &str,
        event_ids: &[String],
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn next_pending_thread_signal(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn ensure_thread_activation(
        &self,
        activation: NewThreadActivation,
    ) -> Result<ThreadActivationRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_thread_activation(
        &self,
        id: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically freezes the logical model route for one Evaluation boundary.
    /// The first non-empty binding wins; later callers observe the persisted
    /// value and must never rewrite an in-flight or recovered Activation.
    async fn bind_thread_activation_model(
        &self,
        id: &str,
        model_alias: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically freezes the configured reasoning policy for this Evaluation.
    async fn bind_thread_activation_reasoning_effort(
        &self,
        id: &str,
        reasoning_effort: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically freezes both physical request-policy coordinates and returns
    /// the authoritative Activation. The first non-empty value for each
    /// coordinate wins independently.
    async fn bind_thread_activation_request_policy(
        &self,
        id: &str,
        model_alias: &str,
        reasoning_effort: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Exact Activation parents for an already-selected scheduler aggregate.
    async fn list_thread_activations_by_ids(
        &self,
        context_id: &str,
        activation_ids: &[String],
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for activation_id in activation_ids {
            if let Some(activation) = self.get_thread_activation(activation_id).await? {
                if activation.context_id == context_id {
                    records.push(activation);
                }
            }
        }
        Ok(records)
    }
    async fn list_context_thread_activations(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Newest terminal Activation history for one Context. Operator and
    /// Context projections must use this bounded read instead of materializing
    /// the Context's complete durable history and truncating it in memory.
    async fn list_recent_terminal_thread_activations(
        &self,
        _context_id: &str,
        _limit: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed bounded list_recent_terminal_thread_activations is not implemented by this store".into())
    }
    /// Exact indexed aggregate read used by Thread detail pages.
    async fn list_thread_activations_by_root(
        &self,
        context_id: &str,
        root_turn_id: &str,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .list_context_thread_activations(context_id, true)
            .await?
            .into_iter()
            .filter(|activation| activation.root_turn_id == root_turn_id)
            .collect())
    }
    /// The immutable first Activation for one logical Thread root.
    ///
    /// Scheduled Threads use a synthetic `root_turn_id`; their original task
    /// is carried by this Activation's trigger Event. Runtime continuation
    /// hydration uses this exact indexed lookup instead of scanning or relying
    /// on whichever Events happen to remain in the active Context projection.
    async fn get_first_thread_activation_by_root(
        &self,
        context_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .list_thread_activations_by_root(context_id, root_turn_id)
            .await?
            .into_iter()
            .min_by(|left, right| {
                left.created_at
                    .cmp(&right.created_at)
                    .then_with(|| left.id.cmp(&right.id))
            }))
    }
    /// Exact aggregate read for a bounded set of Thread roots. Production
    /// stores override this with one query so Dashboard history never becomes
    /// one query per Thread.
    async fn list_thread_activations_by_roots(
        &self,
        context_id: &str,
        root_turn_ids: &[String],
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for root_turn_id in root_turn_ids {
            records.extend(
                self.list_thread_activations_by_root(context_id, root_turn_id)
                    .await?,
            );
        }
        Ok(records)
    }
    /// Indexed child windows for an explicitly selected, bounded root page.
    /// Each root has at most 201 live candidates and 200 terminal candidates;
    /// current board limits/exact counters disclose overflow independently.
    async fn list_scheduler_thread_activations_by_roots(
        &self,
        _context_id: &str,
        _root_turn_ids: &[String],
        _terminal_limit_per_root: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("bounded Activation root pages are not implemented".into())
    }
    /// Bounded global scheduler projection used by Runtime-level operator
    /// surfaces. It never scans persisted Events.
    async fn list_active_thread_activations(
        &self,
        limit: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bounded active rows for an already selected operator Context set. The
    /// Context predicate must be applied before LIMIT in production stores.
    async fn list_active_thread_activations_for_contexts(
        &self,
        context_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_ids, limit);
        Err("indexed bounded list_active_thread_activations_for_contexts is not implemented by this store".into())
    }
    /// Bounded, globally ordered durable admission source. The returned class
    /// is derived from the immutable Trigger Event by the Runtime-owned policy;
    /// durable age participates in the DB ordering so overflow cannot starve
    /// outside the in-memory window. Declared dialogue/delivery rows retain
    /// their reserved waiting room even when old general rows have aged into
    /// the same effective class. Callers must not scan all Context Events
    /// to rebuild this queue.
    async fn list_queued_thread_activations_for_admission(
        &self,
        limit: usize,
        dialogue_delivery_reserved_queue_slots: usize,
        aging_promotion_interval_ms: u64,
    ) -> Result<
        Vec<(ThreadActivationRecord, crate::admission::AdmissionClass)>,
        Box<dyn std::error::Error + Send + Sync>,
    >;
    /// Whether a queued Activation may attempt the durable `running`
    /// transition now. Non-dialogue Threads are always runnable here.
    ///
    /// DialogueTurns are serialized per Session: a candidate waits while
    /// another DialogueTurn is running and, when several principals have
    /// distinct queued turns in one Session, only the oldest candidate may
    /// enter. The final transition remains protected by
    /// `update_thread_activation`; this query keeps blocked rows out of the
    /// in-memory admission window so they do not busy-loop.
    /// A completed pass with an unreleased lane and its exact pending Signal
    /// still owns that lane until its continuation materializes. Admitting a
    /// later input in this gap would strand both it and the continuation.
    async fn dialogue_turn_activation_runnable(
        &self,
        activation_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    /// Persistently releases a running DialogueTurn from the per-Session
    /// dialogue lane while its physical work continues. Idempotent: returns
    /// `true` only for the first successful release.
    async fn release_dialogue_turn_activation(
        &self,
        activation_id: &str,
        released_at: DateTime<Utc>,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn update_thread_activation(
        &self,
        id: &str,
        expected_revision: u64,
        status: ThreadActivationStatus,
        claimed_by: Option<&str>,
        lease_expires_at: Option<DateTime<Utc>>,
        context_snapshot_version: Option<u64>,
    ) -> Result<ThreadActivationMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Checkpoint a drained assistant tool batch before releasing its local
    /// execution stack. This is not a terminal outcome: pending Jobs, claimed
    /// Signals and the immutable assistant call keep their original identity.
    /// Any approval/Job change makes the same queued Activation eligible again.
    /// Callers must join all started sibling futures before this boundary.
    async fn suspend_thread_activation_for_approval(
        &self,
        request: ActivationApprovalWaitRequest,
    ) -> Result<ThreadActivationMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Exact persisted call identity for approval continuation recovery. This
    /// survives re-claim and a second crash; terminalization clears it.
    async fn get_thread_activation_approval_wait(
        &self,
        activation_id: &str,
    ) -> Result<Option<ActivationApprovalWaitCheckpoint>, Box<dyn std::error::Error + Send + Sync>>;
    /// Persist a recoverable model step only while its worker still owns
    /// this Activation. A later owner may replay an already committed step.
    async fn append_activation_boundary(
        &self,
        _event: &crate::event::Event,
        _claimant: &str,
        _wait: Option<&crate::memory::NewRuntimeTimer>,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
        Err("Store does not support claimant-fenced Activation boundaries".into())
    }
    /// Commit the one authoritative outcome boundary for a Thread Activation.
    ///
    /// A terminal outcome marks both Activation and Thread terminal. A
    /// `provider_wait` disposition instead marks only the Activation terminal
    /// and atomically registers a required Thread Resource dependency while
    /// leaving the logical Thread open. Callers must not reproduce either
    /// transition in a second transaction.
    async fn commit_activation_outcome(
        &self,
        activation_id: &str,
        event: &crate::event::Event,
    ) -> Result<ActivationOutcomeCommit, Box<dyn std::error::Error + Send + Sync>>;
    /// A scheduler worker must prove it still owns this Activation in the
    /// outcome transaction. Heartbeats change the revision, not the claimant.
    /// The original entry point remains available to unleased Store callers;
    /// never silently downgrade a worker commit on an older implementation.
    async fn commit_activation_outcome_with_claim(
        &self,
        activation_id: &str,
        event: &crate::event::Event,
        expected_claimant: Option<&str>,
    ) -> Result<ActivationOutcomeCommit, Box<dyn std::error::Error + Send + Sync>> {
        if expected_claimant.is_some() {
            return Err("Store does not support claimant-fenced Activation outcomes".into());
        }
        self.commit_activation_outcome(activation_id, event).await
    }
    /// Atomically starts a new Evaluation generation for one failed logical
    /// DialogueTurn. The immutable user Event remains the causal root; the
    /// retry Event and its Signal Outbox are committed with the generation
    /// bump, so a crash cannot leave a reopened Thread without a wakeup.
    async fn restart_dialogue_turn(
        &self,
        request: DialogueTurnRetryRequest,
    ) -> Result<DialogueTurnRetryMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable deterministic control plane for Runtime-owned Yao programs.
///
/// Claim/heartbeat/terminal transitions are fenced exactly like physical
/// Execution Jobs. Suspending a plan does not execute a child itself: it
/// records the Kernel primitive it is waiting for and releases ownership.
#[async_trait::async_trait]
pub trait PlanExecutionStore: Send + Sync {
    /// Idempotent on `(activation_id, tool_call_id)`. Reusing that causal key
    /// with a different program or route is rejected.
    async fn create_plan_execution(
        &self,
        execution: NewPlanExecution,
    ) -> Result<PlanExecutionRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_plan_execution(
        &self,
        id: &str,
    ) -> Result<Option<PlanExecutionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_plan_executions(
        &self,
        filter: PlanExecutionFilter,
    ) -> Result<Vec<PlanExecutionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Claims queued work or safely takes over an expired pure-control claim.
    async fn claim_plan_execution(
        &self,
        id: &str,
        expected_revision: u64,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<PlanExecutionMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn heartbeat_plan_execution(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
        state_json: &JsonValue,
        budget_json: &JsonValue,
    ) -> Result<PlanExecutionMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Cancellation/error-safe claim release. The exact claim fence must
    /// still be current; otherwise a newer worker or a committed suspension
    /// wins and this operation is rejected without reopening it.
    async fn release_plan_execution_claim(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: &str,
    ) -> Result<PlanExecutionMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Releases the claim while waiting on a child primitive that does not
    /// require an additional durable row.
    ///
    /// Physical `call` effects must use
    /// `create_execution_job_and_suspend_plan`; creating the child and
    /// suspending the Plan separately leaves a crash gap.
    #[allow(clippy::too_many_arguments)]
    async fn suspend_plan_execution(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: &str,
        state_json: &JsonValue,
        budget_json: &JsonValue,
        pending_kind: PlanExecutionWaitKind,
        pending_id: &str,
    ) -> Result<PlanExecutionMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically materializes one physical child and releases the current
    /// Plan claim into `waiting(execution_job, child.id)`.
    ///
    /// Replaying the exact already-committed hand-off returns `existing`.
    /// A different child, machine state, route or causal identity is rejected.
    #[allow(clippy::too_many_arguments)]
    async fn create_execution_job_and_suspend_plan(
        &self,
        plan_id: &str,
        expected_revision: u64,
        claim_token: &str,
        state_json: &JsonValue,
        budget_json: &JsonValue,
        job: NewExecutionJob,
    ) -> Result<PlanExecutionJobCommit, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically appends one internal inference request (including its
    /// Scheduler Signal Outbox row) and releases the current Plan claim into
    /// `waiting(evaluation, activation_id)`.
    ///
    /// `activation_id` is the deterministic identity the Scheduler will
    /// derive from `request_event.id`. Exact replay returns `existing`.
    #[allow(clippy::too_many_arguments)]
    async fn create_evaluation_and_suspend_plan(
        &self,
        plan_id: &str,
        expected_revision: u64,
        claim_token: &str,
        state_json: &JsonValue,
        budget_json: &JsonValue,
        request_event: &crate::event::Event,
        activation_id: &str,
    ) -> Result<PlanEvaluationCommit, Box<dyn std::error::Error + Send + Sync>>;
    /// Validates the complete durable route of a waiting deterministic infer
    /// child and returns its Activation. As a narrowly-scoped compatibility
    /// repair, an otherwise exact pre-parent-route row may adopt the Plan's
    /// existing parent Activation when both the Signal and child Activation
    /// parent columns are NULL. Non-NULL conflicts are never rewritten.
    async fn reconcile_plan_evaluation_activation(
        &self,
        plan_id: &str,
        activation_id: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Makes a waiting plan runnable after validating the exact child route.
    async fn resume_plan_execution(
        &self,
        id: &str,
        expected_revision: u64,
        pending_kind: PlanExecutionWaitKind,
        pending_id: &str,
        state_json: &JsonValue,
        budget_json: &JsonValue,
    ) -> Result<PlanExecutionMutation, Box<dyn std::error::Error + Send + Sync>>;
    #[allow(clippy::too_many_arguments)]
    async fn finish_plan_execution(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: &str,
        status: PlanExecutionStatus,
        state_json: &JsonValue,
        budget_json: &JsonValue,
        result_json: Option<&JsonValue>,
        error: Option<&str>,
    ) -> Result<PlanExecutionMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn cancel_plan_execution(
        &self,
        id: &str,
        expected_revision: u64,
        reason: Option<&str>,
    ) -> Result<PlanExecutionMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable join authority for independently scheduled sibling Threads.
///
/// Creation is normally part of `commit_schedule_transaction`; these reads
/// and reconciliation operations are shared by Runtime, SDK and operator
/// surfaces so none of them infer group state from Events independently.
#[async_trait::async_trait]
pub trait ThreadGroupStore: Send + Sync {
    async fn count_group_members(
        &self,
        _ids: &[String],
    ) -> Result<
        Vec<crate::scheduler::domain::GroupMemberCounts>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("bounded Group statistics are not implemented".into())
    }
    async fn read_group_member_page(
        &self,
        _id: &str,
        _cursor: Option<String>,
        _limit: usize,
    ) -> Result<
        crate::memory::directory::CursorPage<ThreadGroupMemberRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("Group member pages are not implemented".into())
    }

    async fn get_thread_group(
        &self,
        id: &str,
    ) -> Result<Option<ThreadGroupRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_thread_groups(
        &self,
        filter: ThreadGroupFilter,
    ) -> Result<Vec<ThreadGroupRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn count_context_active_thread_groups(
        &self,
        context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .list_thread_groups(ThreadGroupFilter {
                context_id: Some(context_id.to_string()),
                include_terminal: false,
                ..ThreadGroupFilter::default()
            })
            .await?
            .len())
    }
    async fn list_thread_groups_by_ids(
        &self,
        context_id: &str,
        group_ids: &[String],
    ) -> Result<Vec<ThreadGroupRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut groups = Vec::new();
        for group_id in group_ids {
            if let Some(group) = self.get_thread_group(group_id).await? {
                if group.context_id == context_id {
                    groups.push(group);
                }
            }
        }
        Ok(groups)
    }
    async fn list_thread_group_members(
        &self,
        group_id: &str,
    ) -> Result<Vec<ThreadGroupMemberRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_thread_group_members_for_groups(
        &self,
        group_ids: &[String],
    ) -> Result<Vec<(String, ThreadGroupMemberRecord)>, Box<dyn std::error::Error + Send + Sync>>
    {
        let mut records = Vec::new();
        for group_id in group_ids {
            records.extend(
                self.list_thread_group_members(group_id)
                    .await?
                    .into_iter()
                    .map(|member| (group_id.clone(), member)),
            );
        }
        Ok(records)
    }
    async fn get_thread_outcome(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadOutcomeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn thread_terminal_sequence(
        &self,
        _thread: &ThreadRecord,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
        Err("scalar Thread terminal proofs are not implemented".into())
    }
    /// Outcomes for a bounded Thread aggregate. Production stores override
    /// this with one indexed query.
    async fn list_thread_outcomes(
        &self,
        thread_ids: &[String],
    ) -> Result<Vec<ThreadOutcomeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut outcomes = Vec::new();
        for thread_id in thread_ids {
            if let Some(outcome) = self.get_thread_outcome(thread_id).await? {
                outcomes.push(outcome);
            }
        }
        Ok(outcomes)
    }
    async fn list_thread_group_outcomes(
        &self,
        group_id: &str,
    ) -> Result<Vec<ThreadOutcomeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_thread_group_outcomes_for_groups(
        &self,
        group_ids: &[String],
    ) -> Result<Vec<(String, ThreadOutcomeRecord)>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for group_id in group_ids {
            records.extend(
                self.list_thread_group_outcomes(group_id)
                    .await?
                    .into_iter()
                    .map(|outcome| (group_id.clone(), outcome)),
            );
        }
        Ok(records)
    }
}

/// A consistent, bounded selection of one Thread and its same-Session/Context
/// descendants. This boundary says nothing about unrelated Context history.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadFamilyRead {
    pub threads: Vec<ThreadRecord>,
    pub has_more: bool,
}

/// Stable Thread lifecycle and completion-delivery projection.
#[async_trait::async_trait]
pub trait ThreadStore: Send + Sync {
    async fn cancellation_thread_page(
        &self,
        _context: &str,
        _session: &str,
        _through: &str,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::product_page::CancellationLocator>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("indexed cancellation page is not implemented".into())
    }

    /// Complete native ownership proofs for one selected recovery page. The
    /// predicate intentionally retains pending dependencies across generations,
    /// matching the existing conservative restart cancellation rule.
    async fn recovery_owned_threads(
        &self,
        _context_id: &str,
        _thread_ids: &[String],
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
        Err("bounded recovery ownership is not implemented".into())
    }
    async fn read_scheduler_recovery_page(
        &self,
        _source: SchedulerRecoverySource,
        _context_id: &str,
        _after: &str,
        _limit: usize,
    ) -> Result<Vec<SchedulerRecoveryLocator>, Box<dyn std::error::Error + Send + Sync>> {
        Err("bounded scheduler recovery locators are not implemented".into())
    }
    async fn scheduler_authority_page(
        &self,
        _request: &crate::memory::audit_page::AuditQuery,
    ) -> Result<crate::memory::audit_page::AuditPage, Box<dyn std::error::Error + Send + Sync>>
    {
        Err("bounded authority pages are not implemented".into())
    }
    async fn scheduler_authority_witnesses(
        &self,
        _context: &str,
        _kind: crate::memory::audit_page::AuditWitness,
        _ids: &[String],
    ) -> Result<Vec<(String, u64)>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed authority witnesses are not implemented".into())
    }
    async fn scheduler_primary_choices(
        &self,
        _context: &str,
        _owners: &[(String, u64)],
    ) -> Result<Vec<(String, u64, String)>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed primary choices are not implemented".into())
    }
    async fn scheduler_invalid_group_dependency(
        &self,
        _context: &str,
        _owner: &str,
        _id: &str,
    ) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed invalid dependency witness is not implemented".into())
    }
    async fn scheduler_dependency_targets(
        &self,
        _context: &str,
        _owner: &str,
        _id: &str,
        _after: &str,
    ) -> Result<
        Vec<crate::memory::audit_page::DependencyTarget>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("bounded dependency targets are not implemented".into())
    }
    async fn scheduler_dependency_heads(
        &self,
        _context: &str,
        _owners: &[(String, String, u64, u64)],
    ) -> Result<
        Vec<crate::memory::dependency_head::DependencyHead>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("indexed dependency headers are not implemented".into())
    }
    async fn thread_wait_heads(
        &self,
        _context: &str,
        _owners: &[(String, u64, u64)],
    ) -> Result<
        Vec<crate::memory::wait_head::ThreadWaitHead>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("indexed wait headers are not implemented".into())
    }
    async fn read_thread_inspection_page(
        &self,
        _thread: &ThreadRecord,
        _query: &inspection_page::ThreadInspectionQuery,
    ) -> Result<inspection_page::ThreadInspectionPage, Box<dyn std::error::Error + Send + Sync>>
    {
        Err("bounded Thread inspection is not supported by this store".into())
    }
    /// Small exact activity facts for a bounded selected Thread set. Never
    /// materializes Activation, Signal, Schedule or Job history payloads.
    async fn read_transfer_projection_recovery_page(
        &self,
        _source: TransferProjectionSource,
        _after: &str,
        _limit: usize,
    ) -> Result<Vec<TransferProjectionCandidate>, Box<dyn std::error::Error + Send + Sync>> {
        Err("bounded transfer recovery locators are not implemented".into())
    }
    async fn thread_activity_flags(
        &self,
        _context_id: &str,
        _thread_ids: &[String],
    ) -> Result<Vec<ThreadActivityFlags>, Box<dyn std::error::Error + Send + Sync>> {
        Err("Bounded Thread activity reads are not supported by this store".into())
    }
    async fn ensure_thread(
        &self,
        thread: NewThread,
    ) -> Result<ThreadRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_thread(
        &self,
        id: &str,
    ) -> Result<Option<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_thread_by_root(
        &self,
        root_turn_id: &str,
    ) -> Result<Option<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Exact authorized source for an on-demand file read. The nullable
    /// target distinguishes an unbound Thread from a missing source.
    async fn session_file_source_target(
        &self,
        _scope: &SessionFileSourceScope<'_>,
    ) -> Result<Option<(String, Option<String>)>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed file source lookup is not implemented".into())
    }
    /// Selected Thread first, followed by FIFO descendants through the actual
    /// parent column. Production stores read one stable snapshot and use the
    /// parent index; unsupported stores must never substitute a Context scan.
    async fn read_thread_family_bounded(
        &self,
        _context_id: &str,
        _session_id: &str,
        _thread_id: &str,
        _limit: usize,
    ) -> Result<Option<ThreadFamilyRead>, Box<dyn std::error::Error + Send + Sync>> {
        Err("Thread family reads are not supported by this store".into())
    }
    /// Exact parent rows for an already-selected scheduler aggregate.
    async fn read_thread_headers(
        &self,
        _context: &str,
        _ids: &[String],
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Thread headers are unsupported by this Store".into())
    }
    async fn list_threads_by_ids(
        &self,
        context_id: &str,
        thread_ids: &[String],
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for thread_id in thread_ids {
            if let Some(thread) = self.get_thread(thread_id).await? {
                if thread.context_id == context_id {
                    records.push(thread);
                }
            }
        }
        Ok(records)
    }
    /// Exact Thread parents for a bounded set of Activation roots.
    async fn list_threads_by_roots(
        &self,
        context_id: &str,
        root_turn_ids: &[String],
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for root_turn_id in root_turn_ids {
            if let Some(thread) = self.get_thread_by_root(root_turn_id).await? {
                if thread.context_id == context_id {
                    records.push(thread);
                }
            }
        }
        Ok(records)
    }
    async fn list_context_threads(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Threads owned by one Session. Production stores override this with an
    /// indexed query; the default keeps alternate stores source-compatible.
    async fn list_session_threads(
        &self,
        context_id: &str,
        session_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .list_context_threads(context_id, include_terminal)
            .await?
            .into_iter()
            .filter(|thread| thread.session_id == session_id)
            .collect())
    }
    async fn list_context_threads_bounded(
        &self,
        context_id: &str,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, include_terminal, limit);
        Err("indexed bounded list_context_threads_bounded is not implemented by this store".into())
    }
    async fn count_context_open_threads(
        &self,
        context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        let _ = context_id;
        Err("indexed bounded count_context_open_threads is not implemented by this store".into())
    }
    /// Newest terminal Thread history for one Context. This is deliberately
    /// separate from the live projection so idle Contexts do not repeatedly
    /// deserialize their entire lifetime.
    async fn list_recent_terminal_threads(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, limit);
        Err("indexed bounded list_recent_terminal_threads is not implemented by this store".into())
    }
    async fn read_activity_page(
        &self,
        _query: &crate::memory::activity_page::ActivityPageQuery,
    ) -> Result<crate::memory::activity_page::ActivityPage, Box<dyn std::error::Error + Send + Sync>>
    {
        Err("bounded activity page is not implemented".into())
    }
    async fn read_terminal_thread_page(
        &self,
        _context_id: &str,
        _cursor: Option<String>,
        _limit: usize,
        _metadata_only: bool,
        _kind: Option<ThreadKind>,
    ) -> Result<
        crate::memory::directory::CursorPage<ThreadRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("bounded terminal Thread page is not implemented".into())
    }
    /// Bounded global Thread projection used by Runtime-level operator
    /// surfaces. Terminal history belongs to the Context detail page.
    async fn list_open_threads(
        &self,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bounded open rows for an already selected operator Context set. The
    /// Context predicate must be applied before LIMIT in production stores.
    async fn list_open_threads_for_contexts(
        &self,
        context_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_ids, limit);
        Err(
            "indexed bounded list_open_threads_for_contexts is not implemented by this store"
                .into(),
        )
    }
    /// Narrow indexed read for completion delivery; avoids scanning every
    /// Thread in a shared Cognitive Context.
    async fn list_session_delivery_threads(
        &self,
        session_id: &str,
        include_deferred: bool,
        limit: usize,
    ) -> Result<Vec<ThreadRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Sessions with recoverable pending/deferred completion results.
    async fn list_pending_delivery_sessions(
        &self,
        limit: usize,
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically bumps the Session's persistent Delivery Timer generation and
    /// computes its due time from the oldest/newest pending result. The due
    /// time can move with the merge window but never past the first result's
    /// max-wait deadline.
    async fn arm_delivery_flush_timer(
        &self,
        timer_id: &str,
        session_id: &str,
        merge_window_secs: u64,
        max_wait_secs: u64,
        snapshot_max_items: usize,
    ) -> Result<Option<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Generation-fenced, idempotent publication of one Delivery wake Event
    /// and its Signal Outbox row.
    async fn commit_delivery_flush(
        &self,
        timer_id: &str,
        generation: u64,
        event: &crate::event::Event,
        thread: &NewThread,
    ) -> Result<DeliveryFlushCommit, Box<dyn std::error::Error + Send + Sync>>;
    /// Generation-fenced fast path for a Delivery Timer whose immutable
    /// snapshot can be rendered without another model request. The reply Event
    /// and every covered `pending/deferred -> delivered` transition commit in
    /// one transaction.
    async fn commit_delivery_flush_reply(
        &self,
        timer_id: &str,
        generation: u64,
        event: &crate::event::Event,
    ) -> Result<DeliveryFlushCommit, Box<dyn std::error::Error + Send + Sync>>;
    #[allow(clippy::too_many_arguments)]
    async fn update_thread(
        &self,
        id: &str,
        expected_revision: u64,
        kind: Option<ThreadKind>,
        lifecycle: Option<ThreadLifecycle>,
        result_text: Option<&str>,
        result_event_id: Option<&str>,
        delivery_status: Option<DeliveryStatus>,
        delivery_event_id: Option<&str>,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Replace only an open Thread's task-scoped Evaluation overrides. An
    /// absent field restores inheritance; CAS fences concurrent lifecycle or
    /// policy changes without restarting the Thread or replaying its inputs.
    async fn update_thread_evaluation_policy(
        &self,
        id: &str,
        expected_revision: u64,
        selection: &crate::model_selection::ModelSelection,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_thread_evaluation_policy(
        &self,
        id: &str,
    ) -> Result<Option<ThreadEvaluationPolicyState>, Box<dyn std::error::Error + Send + Sync>>;
    /// Revision-fenced operator control. Pause/resume only changes scheduler
    /// admission; cancel is terminal and advances the generation fence so late
    /// outcomes from already-running Activations cannot revive the Thread.
    async fn control_thread(
        &self,
        id: &str,
        expected_revision: u64,
        action: ThreadControlAction,
        reason: Option<&str>,
        actor: Option<&str>,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically fences the current physical generation and enqueues the
    /// corrected intent as the first Signal of the next generation. The
    /// logical Thread, Group membership and Supervisor barrier are preserved.
    async fn supersede_thread(
        &self,
        id: &str,
        expected_revision: u64,
        event: &crate::event::Event,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Revision-fenced first binding of a Thread to one physical destination.
    /// A bound Thread cannot be silently moved to a different Target.
    async fn bind_thread_target(
        &self,
        id: &str,
        expected_revision: u64,
        target_id: &str,
    ) -> Result<ThreadMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable scheduling intentions and their revision-fenced dispatches.
#[async_trait::async_trait]
pub trait ScheduleStore: Send + Sync {
    async fn ensure_schedule(
        &self,
        intent: NewSchedule,
    ) -> Result<ScheduleRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_schedule(
        &self,
        id: &str,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Control-plane read used by `schedule inspect`. It deliberately returns
    /// the revision token required by every subsequent Schedule mutation.
    async fn inspect_schedule(
        &self,
        id: &str,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn pause_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn resume_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Replaces the timing rule as one CAS operation. Dependency ownership and
    /// its reverse index are intentionally left untouched, so a timing-only
    /// reschedule cannot partially rewrite dependency routing. A one-shot rule
    /// that already reached `dispatched` cannot be rewound: its Signal is an
    /// immutable physical fact, and replay must use a new Schedule identity.
    async fn reschedule_schedule(
        &self,
        id: &str,
        expected_revision: u64,
        not_before: Option<DateTime<Utc>>,
        interval_seconds: Option<u64>,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.reschedule_schedule_with_model_selection(
            id,
            expected_revision,
            not_before,
            interval_seconds,
            Default::default(),
        )
        .await
    }
    /// Atomically replaces timing and any supplied model controls. Omitted
    /// controls preserve the existing schedule policy; dispatched work is immutable.
    async fn reschedule_schedule_with_model_selection(
        &self,
        id: &str,
        expected_revision: u64,
        not_before: Option<DateTime<Utc>>,
        interval_seconds: Option<u64>,
        model_selection: crate::model_selection::ModelSelection,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn cancel_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically creates new Threads and queued intents, including the
    /// initial Schedule timer of each newly spawned detached Thread.
    /// Validation happens before commit, so a failed multi-operation
    /// schedule_tx never leaves a partially-created scheduling plan.
    async fn commit_schedule_transaction(
        &self,
        objectives: &[NewScheduledObjective],
        objective_waits: &[ScheduledObjectiveWaitBinding],
        threads: &[NewThread],
        intents: &[NewSchedule],
        groups: &[NewThreadGroupPlan],
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Revision-fenced supervision handoff.  Implementations must update the
    /// Thread, source/target Groups, optional new Objective and immutable audit
    /// Events in one physical database transaction.
    async fn promote_attached_thread(
        &self,
        request: ThreadPromotionRequest,
    ) -> Result<ThreadPromotionMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_schedules(
        &self,
        thread_id: Option<&str>,
        status: Option<ScheduleStatus>,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Schedule occurrences committed before a crash but not yet delivered to
    /// their still-open Thread. Production stores implement this as an indexed
    /// Event/Thread/Signal anti-join, so restart recovery never scans all
    /// historical `chat/schedule_due` Events.
    async fn list_undelivered_schedule_events(
        &self,
    ) -> Result<Vec<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(Vec::new())
    }
    /// Context-scoped schedule projection used by observability surfaces.
    /// The ownership join belongs in SQLite so one Context never scans every
    /// other Agent's scheduled work.
    async fn list_context_schedules(
        &self,
        context_id: &str,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bounded operator inventory of Schedules in a Context. Active rows are
    /// always returned independently of the bounded recent-Thread page: a
    /// quiet or terminal template Thread must not make a live timer disappear
    /// from the control surface. `include_terminal` adds recent history so an
    /// operator can explain and audit work already emitted by a timer.
    async fn list_context_schedule_inventory_bounded(
        &self,
        context_id: &str,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, include_terminal, limit);
        Err("indexed bounded list_context_schedule_inventory_bounded is not implemented by this store".into())
    }
    async fn count_context_active_schedules(
        &self,
        context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        let _ = context_id;
        Err(
            "indexed bounded count_context_active_schedules is not implemented by this store"
                .into(),
        )
    }
    /// Schedule projection for an already selected Thread aggregate.
    async fn list_thread_schedules(
        &self,
        context_id: &str,
        thread_ids: &[String],
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        Ok(self
            .list_context_schedules(context_id)
            .await?
            .into_iter()
            .filter(|schedule| thread_ids.contains(&schedule.thread_id))
            .collect())
    }
    /// Advance every queued schedule which names `dependency_thread_id` in
    /// the persistent reverse dependency index. The revision bump fences any
    /// timer generation that may already be claimed while the dependency
    /// crosses its terminal boundary.
    async fn wake_schedules_for_dependency(
        &self,
        dependency_thread_id: &str,
    ) -> Result<Vec<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn claim_schedule(
        &self,
        id: &str,
        expected_revision: u64,
        next_not_before: Option<DateTime<Utc>>,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically advances a Schedule only while its durable Thread owner is
    /// still admissible. Objective-supervised owners must belong to the active
    /// Objective generation; an earlier process-local read is not a sufficient
    /// fence against a concurrent operator pause/cancel/resume.
    ///
    /// `commit_scheduled_dispatch` additionally appends the due Event and its
    /// Thread Signal in the same transaction. The caller must use
    /// EventBus::dispatch_persisted only after that transaction commits.
    async fn commit_scheduled_dispatch(
        &self,
        id: &str,
        expected_revision: u64,
        next_not_before: Option<DateTime<Utc>>,
        event: &crate::event::Event,
        occurrence_thread: Option<&NewThread>,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>>;
}

/// Atomic user-message ingress and user-visible Thread delivery boundary.
#[async_trait::async_trait]
pub trait DeliveryIngressStore: Send + Sync {
    /// Commit a nonterminal typed delivery with an active-generation and current
    /// Principal fence. Duplicate IDs must have identical output content.
    async fn commit_io_output(
        &self,
        _event: &crate::event::Event,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        Err("This Store does not support typed Session output".into())
    }
    /// Exact idempotency lookup. Authorization must precede reading its Event.
    async fn message_event_id(
        &self,
        _session_id: &str,
        _client_message_id: &str,
    ) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
        Err("This Store does not support typed Session IO lookup".into())
    }
    /// Atomically append one user-visible delivery and mark every covered
    /// completion delivered. A completion can therefore never be delivered by
    /// two concurrent Delivery evaluations.
    async fn commit_thread_delivery(
        &self,
        thread_ids: &[String],
        event: &crate::event::Event,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn claim_message(
        &self,
        session_id: &str,
        client_message_id: &str,
        event: &crate::event::Event,
        dispatch_mode: MessageDispatchMode,
    ) -> Result<MessageClaim, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically persist an internal coordination Event and the target
    /// Session's fresh DialogueTurn Signal. The Event is not a User Message
    /// and never participates in interrupt/batch semantics.
    async fn claim_session_signal(
        &self,
        event: &crate::event::Event,
    ) -> Result<SessionSignalClaim, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically validates and clears one durable checkpoint generation,
    /// persists its Event, and appends the direct Signal to a live Thread.
    async fn claim_background_thread_wake(
        &self,
        event: &crate::event::Event,
        job_id: &str,
        expected_checkpoint_generation: u64,
        thread_id: &str,
    ) -> Result<BackgroundThreadWakeClaim, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically close a checkpoint that typed routing deliberately cannot
    /// deliver (for example, a terminal supervisor-owned child) and persist
    /// the immutable suppression reason. `false` means the generation was
    /// already stale and no audit fact was created.
    async fn suppress_background_checkpoint(
        &self,
        event: &crate::event::Event,
        job_id: &str,
        expected_checkpoint_generation: u64,
        outcome: &str,
        operator_attention: bool,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically escalate one durable background-task wake into a fresh
    /// DialogueTurn in the owning Session when the owning Execution Thread is
    /// terminal or missing. The wake Event itself becomes the new
    /// `root_turn_id`; the original Thread/Activation are recorded in the
    /// payload as `source_thread_id`/`source_activation_id`.
    ///
    /// When `expected_checkpoint_generation` is `Some`, the same transaction
    /// validates and clears the Job checkpoint state (`checkpoint_generation`
    /// must still equal that value). Pass `None` for terminal-result Session
    /// fallback: that path must not require a live checkpoint generation and
    /// must not clobber an unrelated armed checkpoint.
    /// Route resolution, Event persistence, DialogueTurn creation, and any
    /// checkpoint clear happen in one transaction, removing the TOCTOU window.
    async fn claim_background_session_wake(
        &self,
        event: &crate::event::Event,
        job_id: &str,
        expected_checkpoint_generation: Option<u64>,
    ) -> Result<BackgroundSessionWakeClaim, Box<dyn std::error::Error + Send + Sync>>;
}

/// Parent/child delegation routing and result handoff.
#[async_trait::async_trait]
pub trait DelegationStore: Send + Sync {
    /// Atomically create the durable routing scaffold for one Delegation.
    /// The child Context must never become externally visible without its
    /// child Session and queued Delegation record: Dashboard/API readers may
    /// observe the Store between later cognitive-seed operations.
    async fn create_delegation_scaffold(
        &self,
        context: NewCognitiveContext,
        session: NewSession,
        delegation: NewDelegation,
    ) -> Result<DelegationRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn create_delegation(
        &self,
        delegation: NewDelegation,
    ) -> Result<DelegationRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_delegation(
        &self,
        id: &str,
    ) -> Result<Option<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_delegation_by_child_session(
        &self,
        child_session_id: &str,
    ) -> Result<Option<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_delegations(
        &self,
        filter: DelegationFilter,
    ) -> Result<Vec<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// A live child whose committed return route belongs to this exact Thread generation.
    async fn has_pending_attached_delegation(
        &self,
        activation: &ThreadActivationRecord,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn read_delegation_page(
        &self,
        _query: &delegation_page::DelegationPageQuery,
    ) -> Result<delegation_page::DelegationPage, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Delegation pages are unsupported by this Store".into())
    }
    async fn list_recent_delegations(
        &self,
        limit: usize,
    ) -> Result<Vec<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        self.list_delegations(DelegationFilter {
            include_terminal: true,
            newest_first: true,
            limit: Some(limit),
            ..Default::default()
        })
        .await
    }
    async fn update_delegation_status(
        &self,
        id: &str,
        status: DelegationStatus,
        result_event_id: Option<&str>,
    ) -> Result<Option<DelegationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically complete one Delegation and enqueue the result Event for its
    /// parent Thread. `false` means another worker already completed it.
    async fn commit_delegation_result(
        &self,
        id: &str,
        event: &crate::event::Event,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;

    /// Return the exact Event committed with its Signal. The Thread may have
    /// ended since the model request, so only the Store can choose the route.
    /// Backends without in-transaction routing preserve the original Event.
    async fn commit_routed_delegation_result(
        &self,
        id: &str,
        event: crate::event::Event,
    ) -> Result<Option<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .commit_delegation_result(id, &event)
            .await?
            .then_some(event))
    }
}

/// Complete Session and scheduler authority required by a Runtime backend.
///
/// The capability traits above let a new physical backend land and verify one
/// coherent boundary at a time. This composition remains the product-facing
/// contract, so a partially implemented backend can never be selected by the
/// Runtime.
pub trait SessionStore:
    SessionDirectoryStore
    + ActivationStore
    + ThreadStore
    + ThreadGroupStore
    + ScheduleStore
    + DeliveryIngressStore
    + DelegationStore
    + ContextRuntimeSnapshotStore
{
}

impl<T> SessionStore for T where
    T: SessionDirectoryStore
        + ActivationStore
        + ThreadStore
        + ThreadGroupStore
        + ScheduleStore
        + DeliveryIngressStore
        + DelegationStore
        + ContextRuntimeSnapshotStore
{
}

/// Persistent Objective control plane. Implementations enforce lifecycle and
/// optimistic concurrency; Objective semantics remain in the Context Mind and persisted Events.
#[async_trait::async_trait]
pub trait ObjectiveStore: Send + Sync {
    async fn count_context_objectives_by_status(
        &self,
        _context_id: &str,
    ) -> Result<std::collections::BTreeMap<String, u64>, Box<dyn std::error::Error + Send + Sync>>
    {
        Err("indexed Objective status counts are not implemented".into())
    }

    async fn create_objective(
        &self,
        objective: NewObjective,
    ) -> Result<ObjectiveRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Creates an Objective and its immutable initialization Events in one
    /// database transaction. The Objective cannot become schedulable before
    /// bindings or other initialization facts are visible.
    async fn create_objective_with_events(
        &self,
        objective: NewObjective,
        events: Vec<crate::event::Event>,
    ) -> Result<ObjectiveRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Read-only routing/preview. Omitted bodies are never mutation authority.
    async fn get_objective_preview(
        &self,
        _id: &str,
    ) -> Result<Option<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Objective preview is not implemented".into())
    }
    async fn get_objective(
        &self,
        id: &str,
    ) -> Result<Option<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Exact Objective parents for an already-selected scheduler aggregate.
    async fn list_objectives_by_ids(
        &self,
        context_id: &str,
        objective_ids: &[String],
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for objective_id in objective_ids {
            if let Some(objective) = self.get_objective(objective_id).await? {
                if objective.context_id == context_id {
                    records.push(objective);
                }
            }
        }
        Ok(records)
    }
    async fn list_context_objectives(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Objectives coordinated or delivered by one Session. Production stores
    /// override this with indexed coordinator/delivery lookups.
    async fn list_session_objectives(
        &self,
        context_id: &str,
        session_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .list_context_objectives(context_id, include_terminal)
            .await?
            .into_iter()
            .filter(|objective| {
                objective.coordinator_session_id == session_id
                    || objective.delivery_session_id == session_id
            })
            .collect())
    }
    async fn list_context_objectives_bounded(
        &self,
        context_id: &str,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, include_terminal, limit);
        Err(
            "indexed bounded list_context_objectives_bounded is not implemented by this store"
                .into(),
        )
    }
    async fn count_context_objective_readiness(
        &self,
        context_id: &str,
        now: DateTime<Utc>,
    ) -> Result<ObjectiveReadinessCounts, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, now);
        Err(
            "indexed bounded count_context_objective_readiness is not implemented by this store"
                .into(),
        )
    }
    async fn list_recoverable_objectives(
        &self,
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_recoverable_objectives_bounded(
        &self,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bounded live Objective rows for an already selected operator Context
    /// set. Production implementations push the Context predicate into SQL.
    async fn list_recoverable_objectives_for_contexts(
        &self,
        context_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_ids, limit);
        Err("indexed bounded list_recoverable_objectives_for_contexts is not implemented by this store".into())
    }
    /// Keyset page over live Objective authority for continuous convergence.
    /// Unlike Dashboard's newest-first bounded view, this cursor eventually
    /// visits every active/waiting/leased Objective without lifetime scans,
    /// OFFSET growth, or starvation behind frequently updated rows.
    async fn list_recoverable_objectives_page(
        &self,
        after: Option<&ObjectiveRecoveryCursor>,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn edit_objective(
        &self,
        id: &str,
        expected_revision: u64,
        stated_objective: &str,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically amend the durable Objective contract and enqueue the
    /// authoritative DialogueTurn notification on its primary Thread. The
    /// Event and semantic revision either commit together or not at all.
    async fn amend_objective_with_signal(
        &self,
        id: &str,
        expected_revision: u64,
        stated_objective: &str,
        event: &crate::event::Event,
        thread: &NewThread,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn update_objective_state(
        &self,
        id: &str,
        expected_revision: u64,
        status: ObjectiveStatus,
        wait_condition: Option<ObjectiveWaitCondition>,
        reason: Option<&str>,
        cause_event_id: Option<&str>,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Persist an audited completion decision without ending the Objective or
    /// releasing its Evaluation lease. The matching Activation consumes this
    /// intent when it atomically commits its final outcome.
    #[allow(clippy::too_many_arguments)]
    async fn prepare_objective_completion(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        activation_id: &str,
        reason: &str,
        evidence_refs: &[String],
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn claim_objective_evaluation(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Returns retained Evaluation ownership, including after an approval has
    /// changed but before a physical Activation has reacquired the lease.
    async fn get_objective_approval_wait(
        &self,
        objective_id: &str,
    ) -> Result<Option<ObjectiveApprovalWait>, Box<dyn std::error::Error + Send + Sync>>;
    /// Reacquire an approval-suspended Evaluation for an already claimed,
    /// durably routed Activation. Does not grant or consume tool permissions.
    async fn admit_objective_activation(
        &self,
        request: ObjectiveActivationAdmission,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Claim an event-driven Evaluation while preserving the Objective's
    /// current required wait. The exact dependency ID is fenced in the store:
    /// no other pending required dependency may be bypassed by this claim.
    async fn claim_objective_interrupt_evaluation(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        pending_dependency_id: &str,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically claim an Objective evaluation lease and enqueue the
    /// continuation Event that will activate its coordinator Thread.
    async fn claim_objective_evaluation_with_signal(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        event: &crate::event::Event,
        thread: &NewThread,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Extend the lease owned by one exact Evaluation fencing token.
    ///
    /// Lease heartbeats are physical liveness metadata: they deliberately do
    /// not advance the Objective semantic revision seen by the model. A stale
    /// worker whose Evaluation ID has already been replaced must receive a
    /// Conflict and stop before crossing another side-effect boundary.
    async fn renew_objective_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Renew an event-driven Evaluation which deliberately coexists with one
    /// exact required dependency. The dependency fence prevents this physical
    /// lease from turning an unrelated waiting Objective into runnable work.
    async fn renew_objective_interrupt_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        pending_dependency_id: &str,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Records the cost of a complete Prompt prepared for model submission. This accounting does not
    /// alter the Objective's semantic revision and uses Evaluation ID to prevent cross-attribution.
    async fn record_objective_evaluation_usage(
        &self,
        id: &str,
        evaluation_id: &str,
        prompt_tokens_used: u64,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn finish_objective_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        tokens_used: u64,
        time_used_seconds: u64,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>>;
}
