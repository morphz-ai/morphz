use super::*;
use crate::memory::*;
use chrono::{DateTime, Utc};

#[async_trait::async_trait]
pub trait EventStore: Send + Sync {
    async fn recall_replies(
        &self,
        _read: &crate::memory::recall_replies::RecallReplyRead<'_>,
    ) -> Result<
        Vec<crate::memory::recall_replies::RecallReply>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Ok(Vec::new())
    }

    /// Resolve only plain, recallable Observation sources of the visible Mind.
    /// No bodies or control-plane IDs. A miss leaves the full ID intact.
    async fn mind_source_sequences(
        &self,
        _context_id: &str,
        _ids: &[String],
        _through: u64,
        _visibility: Option<String>,
    ) -> Result<Vec<(String, u64)>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(Vec::new())
    }

    /// Advisory only. Never substitute a past page for an authorized read.
    async fn prior_recall_end(
        &self,
        _read: &PriorRecall<'_>,
    ) -> Result<Option<usize>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(None)
    }

    /// Selections are durable even if a later transaction retires the
    /// assistant call. One selection per model response, including parallel tools.
    async fn turn_selections(
        &self,
        _activation: &ThreadActivationRecord,
        _thread: &str,
        _through: u64,
    ) -> Result<Option<(usize, usize)>, Box<dyn std::error::Error + Send + Sync>> {
        // Legacy, projection-only stores may not have an execution journal.
        Ok(None)
    }

    /// Exact totals for one thread, including requests outside the monitor page.
    async fn get_thread_cache_usage(
        &self,
        _context: &str,
        _thread: &str,
    ) -> Result<thread_cache::ThreadCacheUsage, Box<dyn std::error::Error + Send + Sync>> {
        Err("thread cache accounting unavailable".into())
    }
    async fn event_input_previews(
        &self,
        _context: &str,
        _ids: &[String],
    ) -> Result<Vec<(String, String)>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Event previews are unsupported by this Store".into())
    }
    fn committed_event_hint(&self) {}
    async fn event_tail_checkpoint(
        &self,
    ) -> Result<event_tail::EventTailCursor, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Event tail checkpoint is not implemented".into())
    }
    async fn read_event_tail_page(
        &self,
        _cursor: &event_tail::EventTailCursor,
        _limit: usize,
    ) -> Result<event_tail::EventTailPage, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Event tail pages are not implemented".into())
    }

    /// Subscribe before reading the initial tail. Hints are coalesced and
    /// retained while a bounded reader is busy; durable rows remain authority.
    fn subscribe_event_changes(
        &self,
    ) -> Result<tokio::sync::watch::Receiver<u64>, Box<dyn std::error::Error + Send + Sync>> {
        Err("Store does not provide durable Event change notifications".into())
    }

    #[cfg(feature = "remote-store")]
    fn as_remote_store(&self) -> Option<&crate::memory::remote::RemoteRuntimeStore> {
        None
    }

    /// Metadata points for a bounded search candidate page, before opening
    /// authorized Event bodies. Never enumerate an entire Session directory.
    async fn event_session_points(
        &self,
        _context_id: &str,
        _event_ids: &[String],
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
        Err("Event Session metadata points are not implemented".into())
    }

    async fn append(
        &self,
        ev: crate::event::Event,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically append an immutable Event and deliver it to an existing
    /// scheduler Thread. Internal producers which already know the owning
    /// Thread must use this instead of the legacy Signal Outbox bridge.
    async fn append_to_thread(
        &self,
        ev: crate::event::Event,
        thread_id: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically commits an ordered group of immutable persisted Events. A
    /// failure rolls back the complete group. Scheduler delivery is an
    /// explicit Kernel operation and is never inferred by this generic API.
    async fn append_batch(
        &self,
        entries: Vec<EventAppend>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    async fn query(
        &self,
        filter: QueryFilter,
    ) -> Result<Vec<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>>;

    /// Read exact, bounded cache evidence under the caller's Context frontier.
    /// An unavailable or incomplete page means canonical evaluation instead.
    async fn read_prompt_cache_events(
        &self,
        _read: crate::memory::prompt_cache_page::PromptCacheRead<'_>,
    ) -> Result<Option<Vec<crate::event::Event>>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(None)
    }

    /// Bounded display-only source read for selected, already authorized
    /// Threads. Durable stores override this with a single partitioned query;
    /// the caller still validates each source's Session/generation/producer.
    async fn list_thread_event_sources(
        &self,
        context_id: &str,
        thread_ids: &[String],
        event_type: &str,
        topics: &[&str],
        per_thread_limit: usize,
    ) -> Result<Vec<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>> {
        if topics.is_empty() {
            return Ok(Vec::new());
        }
        let mut events = Vec::new();
        for thread_id in thread_ids.iter().take(2_000) {
            events.extend(
                self.query(QueryFilter {
                    context_id: Some(context_id.to_string()),
                    thread_id: Some(thread_id.clone()),
                    types: vec![event_type.into()],
                    topics: topics.iter().map(|topic| (*topic).into()).collect(),
                    latest_k: Some(per_thread_limit.clamp(1, 129)),
                    ..Default::default()
                })
                .await?,
            );
        }
        Ok(events)
    }

    /// Lazily materialize causal route columns for legacy Events of one
    /// Dashboard Thread. This mutates only a rebuildable query projection,
    /// never the immutable Event payload. The default keeps lightweight test
    /// stores compatible; durable stores override it.
    async fn backfill_causal_projection_for_thread(
        &self,
        _context_id: &str,
        _session_id: &str,
        _thread_id: &str,
        _topic: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        Ok(())
    }

    /// Reads the current operator acknowledgement Projection. Implementations
    /// must not reconstruct it by scanning immutable Events per request.
    async fn list_attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_attention_acknowledgement(
        &self,
        context_id: &str,
        key: &str,
    ) -> Result<Option<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>>
    {
        Ok(self
            .list_attention_acknowledgements(context_id)
            .await?
            .into_iter()
            .find(|record| record.key == key))
    }
    async fn list_attention_acknowledgements_bounded(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = self.list_attention_acknowledgements(context_id).await?;
        records.truncate(limit);
        Ok(records)
    }

    /// Reads acknowledgement changes strictly after one immutable Event
    /// sequence. Implementations return ascending sequence order so callers
    /// can advance a durable incremental cursor without gaps.
    async fn list_attention_acknowledgements_after(
        &self,
        context_id: &str,
        after_event_sequence: u64,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = self.list_attention_acknowledgements(context_id).await?;
        records.retain(|record| record.event_sequence > after_event_sequence);
        records.sort_by(|left, right| {
            left.event_sequence
                .cmp(&right.event_sequence)
                .then_with(|| left.key.cmp(&right.key))
        });
        records.truncate(limit);
        Ok(records)
    }
}

/// Bounded, rebuildable Session presentation read. The immutable Event Store
/// remains the source of truth; this index contains no copied message body or
/// Platform project membership. Callers must authorize the Session and then
/// check each returned input root against their own domain permissions.
#[async_trait::async_trait]
pub trait SessionTimelineStore: Send + Sync {
    async fn lane_message_chunk(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        lane_id: &str,
        entry_id: &str,
        event_id: &str,
        offset: i64,
    ) -> Result<Option<crate::lane::MessageChunk>, Box<dyn std::error::Error + Send + Sync>>;
    async fn session_event_sequence(
        &self,
        session_id: &str,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>>;

    async fn lane_root_route(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<crate::lane::LaneRootRoute>, Box<dyn std::error::Error + Send + Sync>>;

    async fn query_scoped_session_timeline(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        scope: &crate::lane::TimelineScope,
        before: Option<&SessionTimelineCursor>,
        limit: usize,
        text_only: bool,
    ) -> Result<Vec<SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>;

    async fn session_lane(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        lane_id: &str,
    ) -> Result<Option<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>>;

    async fn session_lanes(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        source_key: Option<&str>,
        before: Option<&crate::lane::LaneCursor>,
        limit: usize,
    ) -> Result<Vec<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>>;

    async fn session_timeline_entry(
        &self,
        session_id: &str,
        entry_id: &str,
    ) -> Result<Option<SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>;

    async fn query_session_timeline(
        &self,
        session_id: &str,
        before: Option<&SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>;

    /// Read message-page members through the indexed text projection. Recovery
    /// metadata remains available through the complete timeline and exact IDs.
    async fn query_session_text_timeline(
        &self,
        session_id: &str,
        before: Option<&SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>;
}

/// Rebuildable lexical projection shared by Tool, CLI, HTTP and Dashboard.
/// Agent Trajectory and the current Context Store remain authoritative;
/// source mutation only enqueues a lightweight Outbox intent. Expensive text
/// extraction and lexical index writes run independently and may be rebuilt
/// from Trajectory facts plus current Context state after failure.
#[async_trait::async_trait]
pub trait RecallProjectionStore: Send + Sync {
    async fn recall_index_capability(
        &self,
    ) -> Result<RecallIndexCapability, Box<dyn std::error::Error + Send + Sync>>;

    async fn search_recall_documents(
        &self,
        context_id: &str,
        normalized_query: &str,
        limit: usize,
    ) -> Result<Vec<RecallSearchHit>, Box<dyn std::error::Error + Send + Sync>>;

    /// Searches the Recall projection with optional lexical and authoritative
    /// Event-time constraints. Time-filtered results are ordered by immutable
    /// Event sequence and use an exclusive `before_sequence` cursor.
    async fn query_recall_documents(
        &self,
        request: RecallDocumentSearchRequest,
    ) -> Result<Vec<RecallSearchHit>, Box<dyn std::error::Error + Send + Sync>>;

    /// Replaces the complete rebuildable index for one Context. This is an
    /// explicit maintenance operation and never mutates Events or Mind state.
    /// Transactional Outbox intents must survive replacement: the input is a
    /// point-in-time snapshot and newer authoritative commits rely on those
    /// intents to converge the rebuilt index after the replacement commits.
    async fn replace_recall_documents(
        &self,
        context_id: &str,
        documents: &[RecallDocument],
    ) -> Result<RecallIndexAudit, Box<dyn std::error::Error + Send + Sync>>;

    async fn inspect_recall_index(
        &self,
        context_id: &str,
    ) -> Result<RecallIndexAudit, Box<dyn std::error::Error + Send + Sync>>;

    /// Claims and projects at most `limit` current Outbox entries. Claims are
    /// leased and generation-fenced so an older worker cannot overwrite a
    /// newer retire/restore or Frame revision.
    async fn project_recall_outbox_batch(
        &self,
        worker_id: &str,
        limit: usize,
    ) -> Result<RecallProjectionBatch, Box<dyn std::error::Error + Send + Sync>>;
}

#[async_trait::async_trait]
pub trait CognitiveClockStore: Send + Sync {
    async fn get_context_cognitive_clock(
        &self,
        context_id: &str,
    ) -> Result<ContextCognitiveClock, Box<dyn std::error::Error + Send + Sync>>;
}

/// Current, transactionally maintained Observation set for Session-aware
/// Context Encoding. Immutable Events remain authoritative history;
/// this Projection contains only observations which have not been retired.
#[async_trait::async_trait]
pub trait SessionProjectionStore: Send + Sync {
    /// Complete ordered current-session projection, or explicit overflow.
    async fn delegation_projection(
        &self,
        _context_id: &str,
        _session_id: &str,
    ) -> Result<Vec<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>> {
        Err("bounded delegation projection unavailable".into())
    }
    async fn query_session_projections(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
    ) -> Result<Vec<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>>;

    async fn read_context_encoding_state_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
        known_context_state_revision: Option<u64>,
    ) -> Result<ContextEncodingStateSnapshot, Box<dyn std::error::Error + Send + Sync>>;
}

/// Persistent physical clock queue shared by every scheduler policy. Claiming
/// is leased so multiple Runtime workers or crash recovery cannot fire one
/// generation concurrently without a deterministic retry boundary.
#[async_trait::async_trait]
pub trait TimerStore: Send + Sync {
    async fn upsert_runtime_timer(
        &self,
        timer: NewRuntimeTimer,
    ) -> Result<RuntimeTimerRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_runtime_timer(
        &self,
        id: &str,
    ) -> Result<Option<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_runtime_timers(
        &self,
        status: Option<RuntimeTimerStatus>,
    ) -> Result<Vec<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn next_runtime_timer_due_at(
        &self,
    ) -> Result<Option<DateTime<Utc>>, Box<dyn std::error::Error + Send + Sync>>;
    async fn claim_due_runtime_timers(
        &self,
        now: DateTime<Utc>,
        claim_token: &str,
        claim_expires_at: DateTime<Utc>,
        limit: usize,
    ) -> Result<Vec<RuntimeTimerRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn complete_runtime_timer(
        &self,
        id: &str,
        generation: u64,
        claim_token: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn retry_runtime_timer(
        &self,
        id: &str,
        generation: u64,
        claim_token: &str,
        due_at: DateTime<Utc>,
        error: Option<&str>,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    /// Cancel a timer which has not crossed the claim boundary. A claimed timer
    /// must finish through its fenced handler so audit state cannot hide a
    /// physical firing and owner-level CAS remains authoritative.
    async fn cancel_runtime_timer(
        &self,
        id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
}

/// Runtime-owned physical tools may publish a domain-specific terminal topic
/// while retaining the canonical `tool_output` event type and complete causal
/// identity. Keep that vocabulary explicit so Store validation does not force
/// every physical capability back into the generic chat topic.
pub(crate) fn execution_job_result_topic_matches(tool_name: &str, topic: &str) -> bool {
    topic == "chat/tool_output"
        || (tool_name == crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME
            && matches!(
                topic,
                "runtime/artifact_transfer_completed"
                    | "runtime/artifact_transfer_failed"
                    | "runtime/artifact_transfer_cancelled"
            ))
}

/// Durable physical execution plane. Every mutating operation is fenced by the
/// Job revision; worker-owned operations additionally require the current claim
/// token. This keeps process ownership separate from semantic Thread outcome.
#[async_trait::async_trait]
pub trait ExecutionJobStore: Send + Sync {
    async fn activation_job_cancellation_page(
        &self,
        _activation: &str,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<product_page::CursorPage<product_page::CancellationLocator>, product_page::Error>
    {
        Err("Job cancellation pages are unsupported by this Store".into())
    }

    /// Exact metadata proof for selected Approval candidates outside a display
    /// page. Absence from that page alone is never an orphan diagnostic.
    async fn live_execution_job_routes(
        &self,
        _context_id: &str,
        _job_ids: &[String],
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Job route proofs are not implemented by this store".into())
    }
    /// Bounded diagnostics for candidate Jobs that are both live and missing
    /// their causal route in one read. Request bodies and result references
    /// are not part of the projection; a Job that has already ended is not a
    /// live diagnostic even if it was present in the preceding candidate page.
    async fn live_execution_job_route_diagnostics(
        &self,
        _context_id: &str,
        _job_ids: &[String],
    ) -> Result<Vec<ExecutionJobRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Job route diagnostics are not implemented by this store".into())
    }
    /// Lightweight approval-UI metadata for active `pending_human` / `pending_auto`
    /// Jobs without hydrating multi-MiB `request_json` bodies.
    async fn list_pending_approval_job_scopes(
        &self,
        context_id: &str,
        job_ids: &[String],
    ) -> Result<Vec<PendingApprovalJobScope>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, job_ids);
        Err("indexed pending approval job scopes are not implemented by this store".into())
    }
    /// Durably arms one background-task checkpoint as a composite Job+Timer
    /// transaction: validates the Job is nonterminal, increments
    /// `checkpoint_generation`, writes `checkpoint_due_at`, and upserts the
    /// physical BackgroundWake Timer in one transaction. `runtime_timers`
    /// remains the single durable clock source; the Job fields are the
    /// semantic contract used at dispatch to validate generation and route.
    async fn register_background_checkpoint(
        &self,
        id: &str,
        check_after_secs: u64,
        wake_source: &str,
    ) -> Result<ExecutionJobCheckpointRegistration, Box<dyn std::error::Error + Send + Sync>>;

    /// Clears one armed checkpoint only if its generation still matches.
    /// Used when a typed route intentionally suppresses a stale/undeliverable
    /// wake instead of creating a DialogueTurn.
    async fn clear_background_checkpoint(
        &self,
        id: &str,
        expected_generation: u64,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;

    /// Atomically materializes one Runtime-owned direct Artifact Transfer.
    /// Exact replay is idempotent; reuse of any causal identity for different
    /// immutable content is rejected.
    async fn ensure_artifact_transfer_execution(
        &self,
        execution: NewArtifactTransferExecution,
    ) -> Result<ArtifactTransferExecutionRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Idempotent on `(activation_id, tool_call_id)`. Reusing that causal key
    /// with different immutable fields is rejected instead of silently merged.
    async fn create_execution_job(
        &self,
        job: NewExecutionJob,
    ) -> Result<ExecutionJobRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_execution_job(
        &self,
        id: &str,
    ) -> Result<Option<ExecutionJobRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn job_metadata_page(
        &self,
        _filter: ExecutionJobFilter,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::job_header::JobHeader>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("indexed Job metadata collection is not implemented".into())
    }
    async fn read_job_header_page(
        &self,
        _filter: ExecutionJobFilter,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<crate::memory::job_header::JobHeaderPage, Box<dyn std::error::Error + Send + Sync>>
    {
        Err("bounded Job headers are not implemented".into())
    }
    async fn read_job_projection_request(
        &self,
        _context_id: &str,
        _session_id: &str,
        _thread_id: &str,
        _job_id: &str,
        _max_bytes: usize,
    ) -> Result<
        crate::memory::job_header::ProjectionRequest,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Err("bounded annotation request proofs are not implemented".into())
    }
    async fn list_execution_jobs(
        &self,
        filter: ExecutionJobFilter,
    ) -> Result<Vec<ExecutionJobRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bounded active Job rows for an already selected operator Context set.
    /// Production stores push the Context predicate before LIMIT so the
    /// Runtime monitor never scans or truncates against unrelated tenants.
    async fn list_active_execution_jobs_for_contexts(
        &self,
        _context_ids: &[String],
        _limit: usize,
    ) -> Result<Vec<ExecutionJobMonitorRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed bounded list_active_execution_jobs_for_contexts is not implemented by this store".into())
    }
    async fn count_context_active_execution_jobs(
        &self,
        _context_id: &str,
    ) -> Result<ExecutionJobContextCounts, Box<dyn std::error::Error + Send + Sync>> {
        Err(
            "indexed bounded count_context_active_execution_jobs is not implemented by this store"
                .into(),
        )
    }
    /// Independently capped Job heads (32 per selected Activation). Product
    /// inspectors disclose continuation; this is never complete Kernel state.
    async fn list_execution_jobs_for_activations(
        &self,
        _context_id: &str,
        _activation_ids: &[String],
    ) -> Result<Vec<ExecutionJobRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err(
            "indexed bounded list_execution_jobs_for_activations is not implemented by this store"
                .into(),
        )
    }
    /// Exact existence over a selected metadata page, with no request/result
    /// body access. This proves child disclosure, never execution authority.
    async fn activation_jobs_exist(
        &self,
        _context_id: &str,
        _activation_ids: &[String],
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed activation Job existence is not implemented by this store".into())
    }
    /// Terminal result outboxes which still need their one deterministic
    /// directed Signal or Session fallback. Production stores use indexed
    /// anti-joins over `thread_signals` and deterministic Runtime Wake/audit
    /// Event ids, keeping startup recovery proportional to unresolved crash
    /// windows even when the original Thread is already terminal or missing.
    async fn list_terminal_execution_jobs_needing_signal(
        &self,
        tool_name: &str,
    ) -> Result<Vec<ExecutionJobRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .list_execution_jobs(ExecutionJobFilter {
                tool_name: Some(tool_name.to_string()),
                include_terminal: true,
                ..ExecutionJobFilter::default()
            })
            .await?
            .into_iter()
            .filter(|job| job.status.is_terminal() && job.result_event_id.is_some())
            .collect())
    }
    /// Claims a queued Job, or consumes a waiting-approval Job when a durable
    /// approval reference is supplied. Running Jobs are never stolen merely
    /// because their lease expired; recovery must first reconcile them.
    #[allow(clippy::too_many_arguments)]
    async fn claim_execution_job(
        &self,
        id: &str,
        expected_revision: u64,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
        approval_ref: Option<&str>,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Extends worker ownership and optionally records the first known moment
    /// at which an external side effect may have begun.
    #[allow(clippy::too_many_arguments)]
    async fn heartbeat_execution_job(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
        side_effect_started_at: Option<DateTime<Utc>>,
        progress_ref: Option<&str>,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Recovery-only transition for an idempotent Job whose previous worker
    /// disappeared before the persisted side-effect boundary. This is never a
    /// generic lease-steal operation.
    async fn requeue_execution_job(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Records intent to cancel without claiming that a running process has
    /// already stopped. A controller must subsequently commit `cancelled`.
    async fn request_cancel_execution_job(
        &self,
        id: &str,
        expected_revision: u64,
        reason: Option<&str>,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Commits exactly one terminal physical fact. Succeeded/failed completion
    /// must carry the current worker claim token; cancelled/lost may be committed
    /// by the control-plane after a revision-fenced reconciliation.
    async fn finish_execution_job(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: Option<&str>,
        terminal: ExecutionJobTerminal,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically commits the terminal physical fact and its immutable result
    /// Event. `wake_thread` is true only for a standalone Action whose own
    /// result is the continuation boundary. The Store then appends the exact
    /// target Thread's durable Signal in this same transaction. Group members
    /// pass false and arm exactly one deterministic ActionGroup-settled Signal
    /// when the Group itself settles.
    #[allow(clippy::too_many_arguments)]
    async fn finish_execution_job_with_event(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: Option<&str>,
        terminal: ExecutionJobTerminal,
        event: &crate::event::Event,
        wake_thread: bool,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Repairs a stale non-terminal Job projection from an immutable result
    /// Event which is already persisted. Unlike normal `finish`,
    /// this recovery boundary does not require a live worker claim; unlike
    /// `finish_with_event`, it must never create the Event it relies on.
    /// The Store must verify the complete Event contents and causal route in
    /// the same transaction before changing the Job.
    async fn reconcile_execution_job_from_event(
        &self,
        id: &str,
        expected_revision: u64,
        terminal: ExecutionJobTerminal,
        event: &crate::event::Event,
        wake_thread: bool,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable coordination authority for sibling Actions emitted by one model
/// response. Individual result Events are immutable and immediately visible;
/// only the final member transition appends the deterministic settled Event
/// and, when requested by its route, the exact owning Thread's durable Signal.
#[async_trait::async_trait]
pub trait ActionGroupStore: Send + Sync {
    async fn create_action_group(
        &self,
        group: NewActionGroup,
        members: Vec<NewActionGroupMember>,
    ) -> Result<ActionGroupRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_action_group(
        &self,
        id: &str,
    ) -> Result<Option<ActionGroupRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_action_groups(
        &self,
        filter: ActionGroupFilter,
    ) -> Result<Vec<ActionGroupRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_action_group_members(
        &self,
        group_id: &str,
    ) -> Result<Vec<ActionGroupMemberRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bulk member projection for bounded recovery pages. Implementations must
    /// return rows ordered by `(group_id, ordinal, tool_call_id)` so callers
    /// can group them without one database round trip per Action Group.
    async fn list_action_group_members_for_groups(
        &self,
        group_ids: &[String],
    ) -> Result<Vec<ActionGroupMemberRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Commits one member's immutable result. The result Event may already
    /// exist because a physical ExecutionJob commits its terminal fact and
    /// Event first; exact Event replay is therefore required to be idempotent.
    /// If this is the final pending member, the Store atomically settles the
    /// Group and appends `settled_event` with one direct Thread Signal.
    async fn commit_action_group_member_result(
        &self,
        group_id: &str,
        tool_call_id: &str,
        status: ActionGroupMemberStatus,
        result_event: &crate::event::Event,
        settled_event: &crate::event::Event,
    ) -> Result<ActionGroupMemberCommit, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable approval authority. Audit Events remain immutable facts, while this
/// Store is the revision-fenced source of truth for pending and decided state.
#[async_trait::async_trait]
pub trait ApprovalStore: Send + Sync {
    /// Idempotently creates a pending request for an existing
    /// `waiting_approval` Execution Job. Exact replay returns `Existing`; the
    /// same identity or causal digest with different immutable content is a
    /// conflict.
    async fn ensure_approval_request(
        &self,
        request: NewApprovalRequest,
    ) -> Result<ApprovalMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_approval(
        &self,
        id: &str,
    ) -> Result<Option<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_principal_pending_approvals(
        &self,
        authority: &ApprovalDecisionAuthority,
        limit: usize,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn read_execution_pending_approval_page(
        &self,
        _scope: &approval_page::ExecutionApprovalScope,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<approval_page::PendingApprovalRecordsPage, Box<dyn std::error::Error + Send + Sync>>
    {
        Err("indexed execution Approval pages are not implemented".into())
    }
    async fn read_principal_pending_approval_page(
        &self,
        _authority: &ApprovalDecisionAuthority,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<PendingApprovalRecordsPage, Box<dyn std::error::Error + Send + Sync>> {
        Err("Principal-scoped Approval pages are not implemented".into())
    }
    async fn get_principal_approval(
        &self,
        authority: &ApprovalDecisionAuthority,
        id: &str,
    ) -> Result<Option<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn read_pending_approval_page(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<PendingApprovalRecordsPage, Box<dyn std::error::Error + Send + Sync>> {
        self.read_filtered_pending_approval_page(cursor, limit, false)
            .await
    }
    async fn read_filtered_pending_approval_page(
        &self,
        _cursor: Option<&str>,
        _limit: usize,
        _human_only: bool,
    ) -> Result<PendingApprovalRecordsPage, Box<dyn std::error::Error + Send + Sync>> {
        Err("bounded pending Approval pages are not implemented".into())
    }
    async fn list_approvals(
        &self,
        filter: ApprovalFilter,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Read Approval authorities through their Execution Job ownership. This
    /// keeps Context observability bounded to one durable aggregate instead
    /// of scanning global approvals or issuing one query per Job.
    async fn list_context_approvals(
        &self,
        context_id: &str,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Pending Approval authorities for one Context. Scheduler observability
    /// uses this live projection to detect requests whose Execution Job no
    /// longer owns a valid result route without scanning lifetime history.
    async fn list_context_pending_approvals(
        &self,
        _context_id: &str,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("Native Context pending Approval query is not implemented".into())
    }
    async fn list_context_pending_approvals_bounded(
        &self,
        _context_id: &str,
        _limit: usize,
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed bounded list_context_pending_approvals_bounded is not implemented by this store".into())
    }
    async fn count_context_pending_approvals(
        &self,
        _context_id: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        Err(
            "indexed bounded count_context_pending_approvals is not implemented by this store"
                .into(),
        )
    }
    /// Approval authorities for an already selected Job aggregate.
    async fn list_job_approvals(
        &self,
        _context_id: &str,
        _job_ids: &[String],
    ) -> Result<Vec<ApprovalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed bounded list_job_approvals is not implemented by this store".into())
    }
    /// Atomically hands an automatic-review request to the human authority
    /// after the reviewer explicitly asks for a person or cannot complete.
    /// The transition is revision-fenced and records the reviewer failure in
    /// both the mutable authority and an immutable audit Event, so restart
    /// recovery does not repeatedly invoke a known-unavailable reviewer.
    async fn commit_approval_escalation_to_human(
        &self,
        _id: &str,
        _expected_revision: u64,
        _reason: &str,
    ) -> Result<ApprovalAuditCommit, Box<dyn std::error::Error + Send + Sync>> {
        Err("this Approval Store does not support automatic-to-human escalation".into())
    }
    /// Atomically commits a revision-fenced allow/deny decision and its
    /// deterministic `runtime/approval_decision` Event. An exact retry of a
    /// committed decision returns `Existing` and repairs a missing Event; an
    /// opposite decision never overwrites it.
    async fn commit_approval_decision(
        &self,
        id: &str,
        expected_revision: u64,
        decision: ApprovalResolution,
    ) -> Result<ApprovalAuditCommit, Box<dyn std::error::Error + Send + Sync>> {
        self.commit_authorized_approval_decision(id, expected_revision, decision, None)
            .await
    }
    /// `None` is the trusted internal/operator path. Public callers supply an
    /// authority; implementations must authorize before exact replay as well.
    async fn commit_authorized_approval_decision(
        &self,
        id: &str,
        expected_revision: u64,
        decision: ApprovalResolution,
        authority: Option<ApprovalDecisionAuthority>,
    ) -> Result<ApprovalAuditCommit, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically cancels a still-pending request (or an unconsumed allowed
    /// grant) and appends the same immutable authority audit Event. Denied and
    /// consumed grants are immutable.
    async fn commit_approval_cancellation(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ApprovalAuditCommit, Box<dyn std::error::Error + Send + Sync>>;
}

/// Reusable but narrowly scoped physical authority. A lease never replaces
/// the immutable per-Job Approval audit: it only lets Runtime derive an exact
/// one-use Job grant without invoking another reviewer when the requested
/// boundary is a subset of the active Thread or Session + Target scope.
#[async_trait::async_trait]
pub trait CapabilityLeaseStore: Send + Sync {
    async fn ensure_capability_lease(
        &self,
        lease: NewCapabilityLease,
    ) -> Result<CapabilityLeaseMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_capability_lease(
        &self,
        id: &str,
    ) -> Result<Option<CapabilityLeaseRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_owned_capability_lease(
        &self,
        _lease_id: &str,
        _principal_id: &str,
    ) -> Result<Option<CapabilityLeaseRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("owned Capability Lease points are not implemented".into())
    }
    async fn list_capability_leases(
        &self,
        filter: CapabilityLeaseFilter,
    ) -> Result<Vec<CapabilityLeaseRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn revoke_capability_lease(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<CapabilityLeaseMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Revision-fenced adjustment that can only reduce an active rule's
    /// permission delta and/or shorten its expiry. Expanding authority always
    /// requires a new human approval.
    async fn restrict_capability_lease(
        &self,
        id: &str,
        expected_revision: u64,
        restriction: CapabilityLeaseRestriction,
    ) -> Result<CapabilityLeaseMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Atomic boundary between durable physical work and its one-use authority.
///
/// This is intentionally separate from `ExecutionJobStore` and
/// `ApprovalStore`: ordinary mutations stay within one aggregate, while these
/// two operations must either commit both aggregates (and, for creation, the
/// immutable request Event) or commit nothing.
#[async_trait::async_trait]
pub trait ExecutionApprovalStore: Send + Sync {
    /// Atomically creates a `waiting_approval` Job, its pending Approval and
    /// the immutable request Event. Exact replay is idempotent; reusing any
    /// identity with different immutable content is fenced as a conflict.
    async fn ensure_execution_job_with_approval(
        &self,
        job: NewExecutionJob,
        approval: NewApprovalRequest,
        request_event: &crate::event::Event,
    ) -> Result<ExecutionApprovalMutation, Box<dyn std::error::Error + Send + Sync>>;

    /// Atomically consumes one exact allowed grant and claims its Job. The
    /// Job and Approval revisions are fenced together, so a grant can never be
    /// consumed without worker ownership (or vice versa).
    #[allow(clippy::too_many_arguments)]
    async fn claim_execution_job_with_grant(
        &self,
        job_id: &str,
        expected_job_revision: u64,
        approval_id: &str,
        expected_approval_revision: u64,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ExecutionApprovalMutation, Box<dyn std::error::Error + Send + Sync>>;

    /// Atomically parks a Running ExecutionJob back to `waiting_approval` and
    /// creates its pending Approval + request Event when an Edge Node escalates
    /// an uncovered local capability requirement to the Control Plane.
    async fn park_running_job_for_edge_approval(
        &self,
        job_id: &str,
        expected_claim_token: &str,
        approval: NewApprovalRequest,
        request_event: &crate::event::Event,
    ) -> Result<ExecutionApprovalMutation, Box<dyn std::error::Error + Send + Sync>>;

    /// Restores the original worker ownership on a `waiting_approval` Job when
    /// an Edge-escalated Approval is denied, cancelled, or superseded by live
    /// `full_access` without issuing a grant.
    async fn restore_waiting_job_claim(
        &self,
        job_id: &str,
        expected_job_revision: u64,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ExecutionJobMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Persistent product-level Session directory. It deliberately owns routing and
/// lifecycle metadata only; Mind semantics remain in the Context event stream.
#[async_trait::async_trait]
pub trait SessionDirectoryStore: Send + Sync {
    async fn read_operator_inventory_page(
        &self,
        _request: RuntimeInventoryQuery,
    ) -> Result<RuntimeInventoryPage, Box<dyn std::error::Error + Send + Sync>> {
        Err("bounded operator inventory is not implemented".into())
    }

    /// Indexed keyset metadata only. Unsupported stores must fail, never fall
    /// back to materializing an unbounded registry and slicing it afterward.
    async fn read_runtime_directory_page(
        &self,
        _query: RuntimeDirectoryQuery,
    ) -> Result<RuntimeDirectoryPage, Box<dyn std::error::Error + Send + Sync>> {
        Err("Runtime directory paging is unsupported by this store".into())
    }

    async fn ensure_principal(
        &self,
        principal: NewPrincipal,
    ) -> Result<PrincipalRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_principal(
        &self,
        id: &str,
    ) -> Result<Option<PrincipalRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn search_principals(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<PrincipalDirectoryPage, Box<dyn std::error::Error + Send + Sync>>;
    async fn bind_session_principal(
        &self,
        session_id: &str,
        principal_id: &str,
    ) -> Result<SessionPrincipalBinding, Box<dyn std::error::Error + Send + Sync>>;
    async fn bind_unbound_sessions_to_principal(
        &self,
        principal_id: &str,
        include_archived: bool,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_session_principals(
        &self,
        session_id: &str,
    ) -> Result<Vec<SessionPrincipalBinding>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_context_principal_bindings(
        &self,
        context_id: &str,
    ) -> Result<Vec<SessionPrincipalBinding>, Box<dyn std::error::Error + Send + Sync>>;
    /// One bounded identity lookup for the Sessions already selected by an
    /// operator projection. At most two live identities per selected Session;
    /// use count_session_principals for complete participant counts.
    async fn list_session_principal_bindings_bounded(
        &self,
        session_ids: &[String],
    ) -> Result<Vec<SessionPrincipalBinding>, Box<dyn std::error::Error + Send + Sync>>;
    /// Complete indexed count for the already selected Session heads. The
    /// directory never materializes every participant to render a +N badge.
    async fn count_session_principals(
        &self,
        _session_ids: &[String],
    ) -> Result<Vec<(String, usize)>, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed participant counts are not implemented".into())
    }
    async fn verify_session_principal(
        &self,
        session_id: &str,
        principal_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn create_agent_bundle(
        &self,
        agent: NewAgent,
        root_context: NewCognitiveContext,
        initial_session: NewSession,
    ) -> Result<AgentBootstrapRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn create_agent(
        &self,
        agent: NewAgent,
    ) -> Result<AgentRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn ensure_agent(
        &self,
        agent: NewAgent,
    ) -> Result<AgentRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_agent(
        &self,
        id: &str,
    ) -> Result<Option<AgentRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_agents(
        &self,
        include_archived: bool,
    ) -> Result<Vec<AgentRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn create_context(
        &self,
        context: NewCognitiveContext,
    ) -> Result<CognitiveContextRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn ensure_context(
        &self,
        context: NewCognitiveContext,
    ) -> Result<CognitiveContextRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_context(
        &self,
        id: &str,
    ) -> Result<Option<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_contexts(
        &self,
        include_archived: bool,
    ) -> Result<Vec<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Bounded Context directory ordered by recent product activity.
    async fn list_recent_contexts(
        &self,
        include_archived: bool,
        limit: usize,
    ) -> Result<Vec<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Updates Context metadata. Archiving a Context also archives every
    /// Session mounted to it in the same database transaction; Events and
    /// projections remain intact and auditable.
    async fn update_context(
        &self,
        id: &str,
        update: ContextUpdate,
    ) -> Result<Option<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Compare-and-swap the Context-scoped requested hard limit. `None`
    /// restores automatic mode while preserving the monotonic revision fence.
    async fn update_context_token_budget(
        &self,
        id: &str,
        requested_hard_token_limit: Option<u64>,
        expected_revision: u64,
    ) -> Result<ContextTokenBudgetMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn set_context_seed(
        &self,
        context_id: &str,
        source_context_id: &str,
        source_version: u64,
        snapshot_hash: &str,
        projection: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    async fn create_session(
        &self,
        session: NewSession,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically creates the Session and its initial Principal binding. A
    /// failed binding must never leave a caller-visible orphan Session.
    async fn create_session_for_principal(
        &self,
        session: NewSession,
        principal_id: &str,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// The Session, mount, Principal binding and initial evaluation defaults
    /// become visible together. Existing IDs conflict without changing policy.
    async fn create_session_for_principal_with_evaluation(
        &self,
        session: NewSession,
        principal_id: &str,
        evaluation: InitialSessionEvaluation,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// The Session, mount, Principal binding, initial sharing policy and
    /// initial evaluation defaults become visible together.
    async fn create_session_for_principal_with_options(
        &self,
        session: NewSession,
        principal_id: &str,
        options: InitialSessionOptions,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn ensure_session(
        &self,
        session: NewSession,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_session(
        &self,
        id: &str,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_sessions(
        &self,
        include_archived: bool,
    ) -> Result<Vec<SessionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_context_sessions(
        &self,
        context_id: &str,
        include_archived: bool,
    ) -> Result<Vec<SessionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// One bounded query for a set of Contexts.  The per-Context window keeps
    /// a Runtime overview proportional to its UI budget instead of the total
    /// Session registry.
    async fn list_context_sessions_bounded(
        &self,
        context_ids: &[String],
        include_archived: bool,
        per_context_limit: usize,
    ) -> Result<Vec<SessionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Aggregate counts for a bounded set of Contexts.
    async fn count_context_sessions(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<ContextSessionCount>, Box<dyn std::error::Error + Send + Sync>>;
    async fn update_session(
        &self,
        id: &str,
        update: SessionUpdate,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Session context-sharing policy. Does not archive the Session or
    /// change shared Mind; it only controls automatic cross-Session history
    /// projection.
    async fn set_session_context_sharing(
        &self,
        id: &str,
        sharing: SessionContextSharing,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn touch_session(
        &self,
        id: &str,
        at: DateTime<Utc>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    async fn update_session_attention(
        &self,
        update: SessionAttentionUpdate,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
    ) -> Result<Option<PrincipalPolicyRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_principal_policies(
        &self,
        agent_id: Option<&str>,
        principal_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<PrincipalPolicyRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn upsert_principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
        update: PrincipalPolicyUpdate,
    ) -> Result<PrincipalPolicyMutation, Box<dyn std::error::Error + Send + Sync>>;
}
