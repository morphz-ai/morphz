mod stage_catalog;
pub(in crate::memory::sqlite) use crate::approval_authority::{
    approval_decision_event, approval_escalation_event, stable_approval_identity, stable_grant_id,
};
pub(in crate::memory::sqlite) use crate::config::SqliteStorageConfig;
pub(in crate::memory::sqlite) use crate::context_store::{
    ContextStateCommit, ContextStateHead, ContextStateRecord,
};
pub(in crate::memory::sqlite) use crate::event::{Event, TYPE_SESSION_SIGNAL, TYPE_TOOL_OUTPUT};
pub(in crate::memory::sqlite) use crate::memory::{
    causal_payload_string, evaluate_thread_completion_contract, evaluate_thread_group_contract,
    is_transient_storage_contention, message_request_fingerprint, stable_thread_id,
    stable_thread_signal_id, thread_cancellation_event, thread_group_barrier_event,
    thread_terminal_barrier_event, validate_thread_supersede_event, ActionGroupFilter,
    ActionGroupMemberCommit, ActionGroupMemberRecord, ActionGroupMemberStatus, ActionGroupRecord,
    ActionGroupStatus, ActionGroupStore, ActivationContextCounts, ActivationOutcomeCommit,
    ActivationStore, AgentBootstrapRecord, AgentRecord, ApprovalAuditCommit, ApprovalFilter,
    ApprovalMutation, ApprovalRecord, ApprovalResolution, ApprovalStatus, ApprovalStore,
    ArtifactTransferExecutionRecord, AttentionAcknowledgementRecord, CapabilityLeaseFilter,
    CapabilityLeaseMutation, CapabilityLeaseRecord, CapabilityLeaseRestriction,
    CapabilityLeaseScope, CapabilityLeaseStatus, CapabilityLeaseStore, CognitiveClockStore,
    CognitiveContextRecord, ContextActivationCausalitySnapshot, ContextCapabilityBindingMutation,
    ContextCapabilityBindingRecord, ContextCapabilityBindingStore, ContextCognitiveClock,
    ContextEncodingStateSnapshot, ContextExecutionResourcesSnapshot,
    ContextRuntimeDirectoryRequest, ContextRuntimeDirectorySnapshot,
    ContextRuntimeSchedulerSnapshot, ContextRuntimeSessionExclusions, ContextRuntimeSnapshotStore,
    ContextSessionCount, ContextStateSummary, ContextStore, ContextTokenBudgetMutation,
    ContextUpdate, DelegationFilter, DelegationRecord, DelegationStatus, DelegationStore,
    DeliveryFlushCommit, DeliveryIngressStore, DeliveryStatus, DialogueTurnRetryMutation,
    DialogueTurnRetryRequest, EdgeCommandMutation, EdgeCommandOutputChunk, EdgeCommandRecord,
    EdgeCommandStatus, EdgeExecutionStore, EdgeOutputStream, EdgeReconciliationReport, EventAppend,
    EventStore, ExecutionApprovalMutation, ExecutionApprovalStore, ExecutionJobContextCounts,
    ExecutionJobFilter, ExecutionJobMonitorRecord, ExecutionJobMutation, ExecutionJobRecord,
    ExecutionJobStatus, ExecutionJobStore, ExecutionJobTerminal, ExecutionNodeMutation,
    ExecutionNodeRecord, ExecutionNodeStatus, ExecutionRetrySafety,
    ExecutionTargetAuthorizationFilter, ExecutionTargetAuthorizationMutation,
    ExecutionTargetAuthorizationRecord, ExecutionTargetAuthorizationScope,
    ExecutionTargetAuthorizationStatus, ExecutionTargetAuthorizationStore, ExecutionTargetFilter,
    ExecutionTargetKind, ExecutionTargetMutation, ExecutionTargetRecord,
    ExecutionTargetRegistration, ExecutionTargetStatus, ExecutionTargetStore,
    InterruptedDialogueTurn, MessageClaim, MessageDispatchMode, MindSnapshotRecord, NewActionGroup,
    NewActionGroupMember, NewAgent, NewApprovalRequest, NewArtifactTransferExecution,
    NewCapabilityLease, NewCognitiveContext, NewDelegation, NewEdgeCommand, NewExecutionJob,
    NewExecutionNodeChallenge, NewExecutionTargetAuthorization, NewNodePairingCode, NewObjective,
    NewPrincipal, NewRuntimeTimer, NewSchedule, NewScheduledObjective, NewSession, NewThread,
    NewThreadActivation, NewThreadGroupPlan, NewThreadSignal, NewWorkAssignment,
    NodePairingCodeError, NodePairingCodeErrorKind, ObjectiveCompletionIntent, ObjectiveMutation,
    ObjectiveReadinessCounts, ObjectiveRecord, ObjectiveRecoveryCursor, ObjectiveStatus,
    ObjectiveStore, ObjectiveWaitCondition, ObjectiveWaitProvenance, PairExecutionNode,
    PendingApprovalJobScope, PrincipalDirectoryEntry, PrincipalDirectoryPage, PrincipalRecord,
    ProviderAccountAffinityRecord, ProviderAccountStateMutation, ProviderAccountStateRecord,
    ProviderAccountStateStore, ProviderAccountStatus, ProviderModelCatalogRecord,
    ProviderModelCatalogStore, ProviderRefreshLeaseRecord, ProviderRouteAccountStateRecord,
    QueryFilter, RecallDocument, RecallDocumentKind, RecallDocumentSearchRequest, RecallIndexAudit,
    RecallIndexCapability, RecallProjectionBatch, RecallProjectionStore, RecallSearchHit,
    RuntimeTimerKind, RuntimeTimerRecord, RuntimeTimerStatus, ScheduleMutation, ScheduleRecord,
    ScheduleStatus, ScheduleStore, ScheduledObjectiveWaitBinding, SessionAttentionState,
    SessionAttentionUpdate, SessionContextSharing, SessionDirectoryStore, SessionMountKind,
    SessionPrincipalBinding, SessionProjectionMutation, SessionProjectionStore, SessionRecord,
    SessionSignalClaim, SessionStatus, SessionUpdate, StorageMaintenanceReport,
    StorageMaintenanceStore, ThreadActivationMutation, ThreadActivationRecord,
    ThreadActivationStatus, ThreadControlAction, ThreadControlState, ThreadGroupFilter,
    ThreadGroupMemberRecord, ThreadGroupMemberStatus, ThreadGroupPolicy, ThreadGroupRecord,
    ThreadGroupStatus, ThreadGroupStore, ThreadKind, ThreadLifecycle, ThreadLifetime,
    ThreadMutation, ThreadOutcomeRecord, ThreadPromotionMutation, ThreadPromotionRecord,
    ThreadPromotionRequest, ThreadRecord, ThreadSignalRecord, ThreadSignalStatus, ThreadStore,
    ThreadSupervision, ThreadSupervisorKind, TimerStore, TransientStorageRetention,
    WorkAssignmentCreateResult, WorkAssignmentMutation, WorkAssignmentMutationResult,
    WorkAssignmentRecord, WorkAssignmentStatus, WorkAssignmentStore,
    DEFAULT_THREAD_SIGNAL_BATCH_LIMIT, EDGE_APPROVAL_WAIT_CLAIMED_BY, EDGE_EXECUTION_AUTHORITY_KEY,
    EDGE_PENDING_APPROVAL_ESCALATION_KEY,
};
pub(in crate::memory::sqlite) use crate::memory::{
    ObjectiveActivationAdmission, ObjectiveApprovalWait,
};
pub(in crate::memory::sqlite) use crate::scheduler::{
    objective_wait_dependency_key, stable_scheduler_dependency_id, NewSchedulerDependency,
    SchedulerDependencyFilter, SchedulerDependencyKind, SchedulerDependencyMutation,
    SchedulerDependencyOwnerKind, SchedulerDependencyRecord, SchedulerDependencyStatus,
    SchedulerDependencyStore, ThreadResourceWakeCommit,
};
pub(in crate::memory::sqlite) use chrono::{DateTime, Utc};
pub(in crate::memory::sqlite) use serde_json::Value as JsonValue;
pub(in crate::memory::sqlite) use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow, SqliteSynchronous,
};
pub(in crate::memory::sqlite) use sqlx::{
    Acquire, ConnectOptions, Connection, QueryBuilder, Row, Sqlite, SqlitePool,
};
pub(in crate::memory::sqlite) use std::collections::{HashMap, HashSet};
pub(in crate::memory::sqlite) use std::sync::Arc;
pub(in crate::memory::sqlite) use tokio::sync::Notify;

mod activation_approval_wait;
mod agent_provider;
mod custom;
mod harness_retention;
mod objective_approval_wait;
mod plan_execution;
mod terminal;
mod user_input;

mod action_group;
mod activation;
mod approval;
mod batch2_migration;
mod context;
mod delegation;
mod delivery;
mod edge;
mod event_and_recall;
mod execution;
mod migrations;
mod objective;
mod provider_state;
mod rows;
mod runtime_snapshot;
mod schedule;
mod scheduler;
mod session;
mod target;
mod thread;
mod thread_group;
mod timer;
mod tx_helpers;

pub(crate) async fn append_cognitive_event(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    append_event_in_transaction(tx, event).await?;
    Ok(())
}

pub(crate) async fn install_fork_work(
    _db: &sqlx::Pool<sqlx::Sqlite>,
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    work: &crate::orchestrator::context::cognitive_version::ordinary::Work,
    now: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let g = &work.genesis;
    let root =
        crate::orchestrator::context::cognitive_version::sqlite::create_branch(tx, work).await?;
    for e in std::iter::once(&g.seed).chain(&g.events) {
        append_cognitive_event(tx, e).await?;
    }
    for doc in &g.recall {
        enqueue_recall_document_in_transaction(tx, doc).await?;
    }
    insert_mind_snapshot_in_transaction(
        tx,
        &g.receipt.context_id,
        0,
        &root.to_string(),
        &g.receipt.projected_hash,
        &g.seed.id,
        now,
    )
    .await?;
    let thread = ensure_thread_in_transaction(tx, &work.thread).await?;
    append_cognitive_event(tx, &work.input).await?;
    if !append_direct_thread_signal_in_transaction(tx, &work.input, &thread.id).await? {
        return Err("missing fork scheduling signal".into());
    }
    Ok(())
}
pub(crate) async fn install_rewind(
    db: &SqlitePool,
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    g: &crate::orchestrator::context::cognitive_version::rewind::Genesis,
    now: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let context = &g.receipt.context_id;
    let adapter =
        crate::context_db_runtime::ContextDbRuntimeAdapter::from_pool_uninitialized(db.clone());
    let record = adapter
        .install_context_state_in_transaction(
            tx,
            context,
            &g.state,
            &g.commitment,
            Some(&g.seed.id),
            g.seed.timestamp,
        )
        .await?;
    if record.head_event_id.as_ref() != Some(&g.seed.id)
        || record.state_hash != g.receipt.projected_hash
    {
        return Err("rewind target already occupied".into());
    }
    for e in std::iter::once(&g.seed).chain(&g.events) {
        append_event_in_transaction(tx, e).await?;
    }
    for doc in &g.recall {
        enqueue_recall_document_in_transaction(tx, doc).await?;
    }
    insert_mind_snapshot_in_transaction(
        tx,
        context,
        0,
        &serde_json::to_string(&g.state)?,
        &g.receipt.projected_hash,
        &g.seed.id,
        now,
    )
    .await
}
mod work_and_maintenance;

#[cfg(test)]
pub(crate) use self::batch2_migration::sqlite_batch2_equivalence_page_sql;
pub(in crate::memory::sqlite) use self::batch2_migration::{
    migrate_sqlite_retire_legacy_and_rename_contextdb, preflight_validate_sqlite_batch2,
};
pub(crate) use self::batch2_migration::{
    sqlite_index_exists, sqlite_table_exists, validate_sqlite_batch2_legacy_equivalence,
    BATCH2_CONTEXTDB_MIGRATION,
};
#[cfg(test)]
pub(in crate::memory::sqlite) use self::session::{
    build_update_session_query, session_timeline_page_statement,
};
pub(in crate::memory::sqlite) use self::{
    approval::*, event_and_recall::*, execution::*, migrations::*, objective::*, rows::*,
    schedule::*, tx_helpers::*,
};

pub struct SqliteStore {
    pub(crate) version_workspace: crate::orchestrator::context::cognitive_version::Workspace,
    pub(in crate::memory::sqlite) pool: SqlitePool,
    // Only message claims using this store share a queue. SQLite remains
    // the write authority for every connection and external process.
    message_writer: tokio::sync::Semaphore,
    pub(in crate::memory::sqlite) event_database_path: Option<std::path::PathBuf>,
    pub(in crate::memory::sqlite) event_changes:
        std::sync::Mutex<Option<super::event_changes::SqliteEventChanges>>,
    pub(in crate::memory::sqlite) edge_command_notify: Arc<Notify>,
    pub(in crate::memory::sqlite) browser_edge_jobs: tokio::sync::broadcast::Sender<String>,
    pub(in crate::memory::sqlite) context_db: crate::context_db_runtime::ContextDbRuntimeAdapter,
}

pub(in crate::memory::sqlite) fn sqlite_version_components(
    version: &str,
) -> Option<(u64, u64, u64)> {
    let components = version
        .split('.')
        .take(3)
        .map(|component| {
            component
                .chars()
                .take_while(|ch| ch.is_ascii_digit())
                .collect::<String>()
                .parse::<u64>()
        })
        .collect::<Result<Vec<_>, _>>();
    let Ok(components) = components else {
        return None;
    };
    let [major, minor, patch] = components.as_slice() else {
        return None;
    };

    Some((*major, *minor, *patch))
}

pub(in crate::memory::sqlite) fn sqlite_has_wal_reset_fix(version: &str) -> bool {
    let Some((major, minor, patch)) = sqlite_version_components(version) else {
        return false;
    };
    (major, minor, patch) >= (3, 51, 3)
        || (major == 3 && minor == 50 && patch >= 7)
        || (major == 3 && minor == 44 && patch >= 6)
}

pub(in crate::memory::sqlite) fn sqlite_has_wal_page_size_fix(version: &str) -> bool {
    sqlite_version_components(version).is_some_and(|version| version >= (3, 54, 0))
}

impl SqliteStore {
    pub(crate) fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    #[cfg(feature = "remote-store")]
    pub(super) fn computation_pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub async fn new(db_path: &str) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Self::new_with_config(db_path, &SqliteStorageConfig::default()).await
    }

    pub async fn new_with_config(
        db_path: &str,
        config: &SqliteStorageConfig,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Self::connect_with_config(db_path, config, false).await
    }

    /// Opens the built-in ContextDB Runtime writer. A storage cutover requires
    /// a fence-aware writer and installs the current fence atomically.
    pub async fn new_for_runtime(
        db_path: &str,
        config: &SqliteStorageConfig,
        session_io: bool,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Self::connect_with_config(db_path, config, session_io).await
    }

    #[cfg(feature = "remote-store")]
    pub(crate) async fn new_disposable_replica(
        db_path: &std::path::Path,
        config: &SqliteStorageConfig,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let path_str = db_path
            .to_str()
            .ok_or("disposable replica database path must be valid UTF-8")?;
        Self::connect_with_config_inner(path_str, config, false, true).await
    }

    async fn connect_with_config(
        db_path: &str,
        config: &SqliteStorageConfig,
        session_io: bool,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Self::connect_with_config_inner(db_path, config, session_io, false).await
    }

    async fn connect_with_config_inner(
        db_path: &str,
        config: &SqliteStorageConfig,
        session_io: bool,
        disposable_replica: bool,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let mut options = SqliteConnectOptions::new()
            .filename(db_path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .foreign_keys(true)
            .busy_timeout(std::time::Duration::from_secs(5)) // 5秒锁重试
            // SQLx emits these events only when a subscriber enables the
            // `sqlx::query` TRACE target. Keeping the callsites available lets
            // the conformance suite enforce statement budgets without making
            // production logs noisy by default.
            .log_statements(log::LevelFilter::Trace);
        if disposable_replica {
            options = options
                .synchronous(SqliteSynchronous::Off)
                .pragma("temp_store", "FILE")
                .pragma("cache_size", "-32768")
                .pragma("wal_autocheckpoint", "1000");
        }

        // Enable connection-pool concurrency to use WAL's single-writer, multiple-reader model.
        let pool = runtime_sqlite_pool_options(config.max_connections)
            .after_connect(move |connection, _| {
                Box::pin(crate::session_io::fence::sqlite_writer(
                    connection, session_io,
                ))
            })
            .connect_with(options)
            .await?;

        crate::session_io::fence::sqlite_check(&mut *pool.acquire().await?, session_io).await?;

        let sqlite_version: String = sqlx::query_scalar("SELECT sqlite_version()")
            .fetch_one(&pool)
            .await?;
        if !sqlite_has_wal_reset_fix(&sqlite_version) {
            pool.close().await;
            return Err(format!(
                "SQLite {sqlite_version} 存在已知 WAL-reset 并发竞态；Morphz 要求 SQLite 3.51.3+（或官方回移版本 3.50.7 / 3.44.6）"
            )
            .into());
        }
        if !sqlite_has_wal_page_size_fix(&sqlite_version) {
            pool.close().await;
            return Err(format!(
                "SQLite {sqlite_version} is vulnerable to WAL page-size memory disclosure (RUSTSEC-2026-0459); Morphz requires SQLite 3.54.0 or newer"
            )
            .into());
        }
        tracing::info!(
            sqlite_version = %sqlite_version,
            max_connections = config.max_connections.max(1),
            automatic_connection_retirement = false,
            event_code = "memory.sqlite.wal_storage.enabled",
            "SQLite WAL Storage enabled"
        );

        // Enable foreign keys for `ON DELETE CASCADE`.
        sqlx::query("PRAGMA foreign_keys = ON;")
            .execute(&pool)
            .await?;

        let has_guard = sqlite_table_exists(&pool, "morphz_session_io_guard").await?;
        let upgraded_pre_batch2 = if has_guard {
            migrate_sqlite_retire_legacy_and_rename_contextdb(&pool, session_io).await?
        } else {
            preflight_validate_sqlite_batch2(&pool, session_io).await?;
            false
        };

        // Morphz is not yet released, so the Scheduler Kernel adopts its
        // canonical domain name directly. SQLite rewrites existing foreign
        // key targets during ALTER TABLE, preserving local development data.
        let has_legacy_activations = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'evaluation_work_items'",
        )
        .fetch_one(&pool)
        .await?
            > 0;
        let has_thread_activations = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'thread_activations'",
        )
        .fetch_one(&pool)
        .await?
            > 0;
        if has_legacy_activations && has_thread_activations {
            return Err(
                "SQLite 同时存在 evaluation_work_items 与 thread_activations，拒绝猜测迁移来源"
                    .into(),
            );
        }
        if has_legacy_activations {
            sqlx::query("ALTER TABLE evaluation_work_items RENAME TO thread_activations")
                .execute(&pool)
                .await?;
        }
        if has_legacy_activations || has_thread_activations {
            let activation_columns = sqlx::query("PRAGMA table_info(thread_activations)")
                .fetch_all(&pool)
                .await?
                .into_iter()
                .map(|row| row.get::<String, _>("name"))
                .collect::<std::collections::HashSet<_>>();
            if activation_columns.contains("parent_work_item_id")
                && !activation_columns.contains("parent_activation_id")
            {
                sqlx::query(
                    "ALTER TABLE thread_activations RENAME COLUMN parent_work_item_id TO parent_activation_id",
                )
                .execute(&pool)
                .await?;
            }
        }

        for (legacy, canonical) in [
            ("work_threads", "threads"),
            ("work_thread_outcomes", "thread_outcomes"),
            ("scheduled_intents", "schedules"),
            ("scheduled_intent_dependencies", "schedule_dependencies"),
        ] {
            let has_legacy = sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
            )
            .bind(legacy)
            .fetch_one(&pool)
            .await?
                > 0;
            let has_canonical = sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
            )
            .bind(canonical)
            .fetch_one(&pool)
            .await?
                > 0;
            if has_legacy && has_canonical {
                return Err(
                    format!("SQLite 同时存在 {legacy} 与 {canonical}，拒绝猜测迁移来源").into(),
                );
            }
            if has_legacy {
                sqlx::query(&format!("ALTER TABLE {legacy} RENAME TO {canonical}"))
                    .execute(&pool)
                    .await?;
            }
        }

        let has_schedule_dependencies = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'schedule_dependencies'",
        )
        .fetch_one(&pool)
        .await?
            > 0;
        if has_schedule_dependencies {
            let dependency_columns = sqlx::query("PRAGMA table_info(schedule_dependencies)")
                .fetch_all(&pool)
                .await?
                .into_iter()
                .map(|row| row.get::<String, _>("name"))
                .collect::<std::collections::HashSet<_>>();
            if dependency_columns.contains("scheduled_intent_id")
                && !dependency_columns.contains("schedule_id")
            {
                sqlx::query(
                    "ALTER TABLE schedule_dependencies RENAME COLUMN scheduled_intent_id TO schedule_id",
                )
                .execute(&pool)
                .await?;
            }
        }

        for table in ["evaluation_outcomes", "thread_outcomes"] {
            let exists = sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
            )
            .bind(table)
            .fetch_one(&pool)
            .await?
                > 0;
            if !exists {
                continue;
            }
            let columns = sqlx::query(&format!("PRAGMA table_info({table})"))
                .fetch_all(&pool)
                .await?
                .into_iter()
                .map(|row| row.get::<String, _>("name"))
                .collect::<std::collections::HashSet<_>>();
            if columns.contains("work_item_id") && !columns.contains("activation_id") {
                sqlx::query(&format!(
                    "ALTER TABLE {table} RENAME COLUMN work_item_id TO activation_id"
                ))
                .execute(&pool)
                .await?;
            }
        }
        migrate_threads_to_canonical_domain(&pool).await?;

        // Initialize schema DDL.
        let ddl = r#"
        CREATE TABLE IF NOT EXISTS events (
            id TEXT PRIMARY KEY,
            timestamp TEXT NOT NULL,
            actor TEXT NOT NULL,
            type TEXT NOT NULL,
            topic TEXT NOT NULL,
            context_id TEXT,
            session_id TEXT,
            thread_id TEXT,
            activation_id TEXT,
            root_turn_id TEXT,
            objective_id TEXT,
            payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_events_user_reply
            ON events(json_extract(payload, '$.objective_id'), json_extract(payload, '$.reply_to_request_id'))
            WHERE json_extract(payload, '$.reply_to_request_id') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_events_topic ON events(topic);
        CREATE INDEX IF NOT EXISTS idx_events_session_time ON events(session_id, timestamp);
        -- A single-column SQLite index is ordered by (session_id, rowid).
        -- Session heads and keyset deltas must seek in append order, not sort
        -- every historical payload through the timestamp/root indexes.
        CREATE INDEX IF NOT EXISTS idx_events_session_sequence ON events(session_id);
        CREATE INDEX IF NOT EXISTS idx_events_session_topic
            ON events(session_id, topic);
        CREATE INDEX IF NOT EXISTS idx_events_session_cache_seed
            ON events(session_id, json_extract(payload,'$.prompt_cache_transport_seed.session_contract_digest'))
            WHERE topic='chat/assistant_call' AND type='agent_call'
              AND json_extract(payload,'$.prompt_cache_transport_seed.session_contract_digest') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_events_context_time ON events(context_id, timestamp);
        CREATE INDEX IF NOT EXISTS idx_events_context_sequence ON events(context_id);
        CREATE INDEX IF NOT EXISTS idx_events_context_topic_time
            ON events(context_id, topic, timestamp);
        CREATE INDEX IF NOT EXISTS idx_events_activation_topic
            ON events(activation_id, topic);
        CREATE TABLE IF NOT EXISTS event_causal_projection_backfills (
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            topic TEXT NOT NULL,
            completed_at TEXT NOT NULL,
            PRIMARY KEY(context_id, session_id, thread_id, topic)
        );

        CREATE TABLE IF NOT EXISTS attention_acknowledgements (
            context_id TEXT NOT NULL,
            key TEXT NOT NULL,
            event_id TEXT NOT NULL UNIQUE,
            event_sequence INTEGER NOT NULL,
            source_kind TEXT NOT NULL,
            source_id TEXT NOT NULL,
            source_revision INTEGER NOT NULL CHECK(source_revision >= 0),
            acknowledged_by TEXT NOT NULL,
            rationale TEXT,
            acknowledged_at TEXT NOT NULL,
            PRIMARY KEY(context_id, key),
            FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_attention_ack_context_time
            ON attention_acknowledgements(context_id, acknowledged_at DESC, event_sequence DESC);
        CREATE INDEX IF NOT EXISTS idx_attention_ack_context_sequence
            ON attention_acknowledgements(context_id, event_sequence, key);

        CREATE TABLE IF NOT EXISTS session_projections (
            event_id TEXT PRIMARY KEY,
            context_id TEXT NOT NULL,
            session_id TEXT,
            event_sequence INTEGER NOT NULL,
            FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_session_projections_context_session
            ON session_projections(context_id, session_id, event_id);

        CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS provider_account_states (
            account_id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL CHECK(revision >= 0),
            status TEXT NOT NULL,
            cooldown_until TEXT,
            last_error_kind TEXT,
            last_used_at TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_provider_account_states_status
            ON provider_account_states(status, cooldown_until, last_used_at);

        CREATE TABLE IF NOT EXISTS provider_route_account_states (
            route_id TEXT NOT NULL,
            account_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision >= 0),
            status TEXT NOT NULL,
            cooldown_until TEXT,
            last_error_kind TEXT,
            last_used_at TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(route_id, account_id)
        );
        CREATE INDEX IF NOT EXISTS idx_provider_route_account_states_status
            ON provider_route_account_states(route_id, status, cooldown_until, last_used_at);

        -- Older releases stored route-local throttling in the account-global row.
        -- Route-scoped state is authoritative now, so discard only those transient
        -- legacy statuses while preserving operator and authentication decisions.
        UPDATE provider_account_states
        SET status = 'ready',
            cooldown_until = NULL,
            last_error_kind = NULL
        WHERE status IN ('rate_limited', 'quota_exhausted', 'cooldown');

        CREATE TABLE IF NOT EXISTS provider_account_affinities (
            route_id TEXT NOT NULL,
            scope_key TEXT NOT NULL,
            account_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision >= 0),
            updated_at TEXT NOT NULL,
            PRIMARY KEY(route_id, scope_key)
        );
        CREATE INDEX IF NOT EXISTS idx_provider_account_affinities_account
            ON provider_account_affinities(account_id, updated_at);

        CREATE TABLE IF NOT EXISTS provider_refresh_leases (
            account_id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL CHECK(generation > 0),
            owner_id TEXT NOT NULL,
            lease_expires_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS provider_model_catalog (
            provider_instance_id TEXT NOT NULL,
            auth_account_id TEXT NOT NULL,
            physical_model TEXT NOT NULL,
            adapter_id TEXT NOT NULL,
            adapter_version TEXT NOT NULL,
            protocol TEXT NOT NULL,
            source TEXT NOT NULL,
            observed_at TEXT NOT NULL,
            PRIMARY KEY(provider_instance_id, auth_account_id, physical_model)
        );
        CREATE INDEX IF NOT EXISTS idx_provider_model_catalog_observed
            ON provider_model_catalog(provider_instance_id, observed_at DESC, physical_model);

        CREATE TABLE IF NOT EXISTS runtime_timers (
            id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL CHECK(generation >= 0),
            kind TEXT NOT NULL CHECK(kind IN ('schedule', 'objective_wait', 'objective_lease', 'background_wake', 'thread_wait', 'activation_lease', 'delivery_flush')),
            owner_id TEXT NOT NULL,
            due_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending', 'claimed', 'fired', 'cancelled')),
            payload_json TEXT NOT NULL,
            claimed_by TEXT,
            claim_expires_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            fired_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_runtime_timers_due
            ON runtime_timers(status, due_at, claim_expires_at, id);
        CREATE INDEX IF NOT EXISTS idx_runtime_timers_owner
            ON runtime_timers(kind, owner_id, generation);

        CREATE TABLE IF NOT EXISTS agents (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
            root_context_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS agent_provider_binding_scopes (
            agent_id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL CHECK(revision >= 1),
            mode TEXT NOT NULL DEFAULT 'restricted' CHECK(mode IN ('inherit', 'restricted')),
            excluded_accounts_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS agent_provider_bindings (
            agent_id TEXT NOT NULL,
            account_id TEXT NOT NULL,
            bound_at TEXT NOT NULL,
            PRIMARY KEY(agent_id, account_id),
            FOREIGN KEY(agent_id) REFERENCES agent_provider_binding_scopes(agent_id)
                ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_agent_provider_bindings_account
            ON agent_provider_bindings(account_id, agent_id);

        CREATE TABLE IF NOT EXISTS cognitive_contexts (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            title TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            seed_context_id TEXT,
            seed_context_version INTEGER,
            seed_snapshot_hash TEXT,
            seed_projection TEXT,
            requested_hard_token_limit INTEGER,
            token_budget_revision INTEGER NOT NULL DEFAULT 0 CHECK(token_budget_revision >= 0),
            FOREIGN KEY(agent_id) REFERENCES agents(id)
        );
        CREATE INDEX IF NOT EXISTS idx_contexts_agent_updated
            ON cognitive_contexts(agent_id, updated_at DESC);

        CREATE TABLE IF NOT EXISTS context_capability_bindings (
            context_id TEXT NOT NULL,
            capability_id TEXT NOT NULL,
            enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
            revision INTEGER NOT NULL CHECK(revision >= 1),
            updated_at TEXT NOT NULL,
            PRIMARY KEY(context_id, capability_id),
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS work_assignments (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            external_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            role TEXT NOT NULL,
            request_id TEXT,
            objective_id TEXT,
            counterparty_id TEXT,
            summary TEXT NOT NULL,
            input_json TEXT NOT NULL,
            output_json TEXT,
            status TEXT NOT NULL CHECK(status IN (
                'queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted'
            )),
            status_reason TEXT,
            lease_expires_at TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision >= 1),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(kind, external_id, role, context_id),
            FOREIGN KEY(agent_id) REFERENCES agents(id),
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id)
        );
        CREATE INDEX IF NOT EXISTS idx_work_assignments_context_status_updated
            ON work_assignments(context_id, status, updated_at DESC, id);
        CREATE INDEX IF NOT EXISTS idx_work_assignments_agent_kind_updated
            ON work_assignments(agent_id, kind, updated_at DESC, id);

        CREATE TABLE IF NOT EXISTS context_cognitive_clocks (
            context_id TEXT PRIMARY KEY,
            tick INTEGER NOT NULL CHECK(tick >= 0),
            last_signal_batch_id TEXT UNIQUE,
            revision INTEGER NOT NULL CHECK(revision >= 0),
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS mind_snapshots (
            id TEXT PRIMARY KEY,
            context_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision >= 0),
            state_json TEXT NOT NULL,
            state_hash TEXT NOT NULL,
            head_event_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(context_id, revision),
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
            FOREIGN KEY(head_event_id) REFERENCES events(id)
        );
        CREATE INDEX IF NOT EXISTS idx_mind_snapshots_context_revision
            ON mind_snapshots(context_id, revision DESC);

        CREATE TABLE IF NOT EXISTS principals (
            id TEXT PRIMARY KEY,
            provider_id TEXT NOT NULL,
            assurance TEXT NOT NULL,
            display_name TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_principals_id_nocase
            ON principals(id COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_principals_display_name_nocase
            ON principals(display_name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_principals_provider_id_nocase
            ON principals(provider_id COLLATE NOCASE);

        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            parent_session_id TEXT,
            title TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
            model_alias TEXT,
            reasoning_effort TEXT,
            permission_mode TEXT CHECK(permission_mode IN ('request_approval', 'auto_review', 'full_access')),
            sandbox_mode TEXT CHECK(sandbox_mode IN ('workspace-write', 'danger-full-access')),
            default_target_id TEXT,
            context_sharing TEXT NOT NULL DEFAULT 'shared'
                CHECK(context_sharing IN ('shared', 'isolated')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_activity_at TEXT NOT NULL,
            FOREIGN KEY(agent_id) REFERENCES agents(id),
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id),
            FOREIGN KEY(parent_session_id) REFERENCES sessions(id)
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_agent_activity
            ON sessions(agent_id, last_activity_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sessions_context_activity
            ON sessions(context_id, last_activity_at DESC, id);
        CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);

        CREATE TABLE IF NOT EXISTS session_principal_bindings (
            session_id TEXT NOT NULL,
            principal_id TEXT NOT NULL,
            bound_at TEXT NOT NULL,
            unbound_at TEXT,
            PRIMARY KEY(session_id, principal_id),
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(principal_id) REFERENCES principals(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_session_principal_bindings_principal
            ON session_principal_bindings(principal_id, unbound_at, session_id);

        CREATE TABLE IF NOT EXISTS principal_policies (
            agent_id TEXT NOT NULL,
            principal_id TEXT NOT NULL,
            permission_mode TEXT CHECK(permission_mode IN ('request_approval', 'auto_review', 'full_access')),
            sandbox_mode TEXT CHECK(sandbox_mode IN ('workspace-write', 'danger-full-access')),
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (agent_id, principal_id),
            FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
            FOREIGN KEY (principal_id) REFERENCES principals(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_principal_policies_principal
            ON principal_policies(principal_id, agent_id);

        CREATE TABLE IF NOT EXISTS principal_context_encounters (
            context_id TEXT NOT NULL,
            principal_id TEXT NOT NULL,
            encounter_id TEXT NOT NULL UNIQUE,
            first_event_id TEXT NOT NULL,
            first_session_id TEXT NOT NULL,
            first_seen_at TEXT NOT NULL,
            PRIMARY KEY(context_id, principal_id),
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
            FOREIGN KEY(principal_id) REFERENCES principals(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS session_mounts (
            session_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            context_id TEXT NOT NULL,
            mount_kind TEXT NOT NULL,
            mounted_at TEXT NOT NULL,
            unmounted_at TEXT,
            attention_state TEXT NOT NULL DEFAULT 'active' CHECK(attention_state IN ('active', 'retired')),
            attention_revision INTEGER NOT NULL DEFAULT 0 CHECK(attention_revision >= 0),
            attention_reason TEXT,
            attention_changed_at TEXT,
            attention_event_id TEXT,
            PRIMARY KEY(session_id, generation),
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id)
        );
        CREATE INDEX IF NOT EXISTS idx_session_mounts_context
            ON session_mounts(context_id, unmounted_at);

        CREATE TABLE IF NOT EXISTS delegations (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            parent_context_id TEXT NOT NULL,
            parent_session_id TEXT NOT NULL,
            child_context_id TEXT NOT NULL,
            child_session_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            task TEXT NOT NULL,
            success_when TEXT,
            context_scope TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
            result_event_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(agent_id) REFERENCES agents(id),
            FOREIGN KEY(parent_context_id) REFERENCES cognitive_contexts(id),
            FOREIGN KEY(parent_session_id) REFERENCES sessions(id),
            FOREIGN KEY(child_context_id) REFERENCES cognitive_contexts(id),
            FOREIGN KEY(child_session_id) REFERENCES sessions(id)
        );
        CREATE INDEX IF NOT EXISTS idx_delegations_parent
            ON delegations(parent_session_id, updated_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_delegations_child
            ON delegations(child_session_id);
        CREATE INDEX IF NOT EXISTS idx_delegations_status_updated
            ON delegations(status, updated_at DESC, id);
        CREATE INDEX IF NOT EXISTS idx_delegations_active_updated
            ON delegations(updated_at, id)
            WHERE status IN ('queued', 'running');
        CREATE INDEX IF NOT EXISTS idx_delegations_parent_context_updated
            ON delegations(parent_context_id, updated_at DESC, id);
        CREATE INDEX IF NOT EXISTS idx_delegations_child_context_updated
            ON delegations(child_context_id, updated_at DESC, id);

        CREATE TABLE IF NOT EXISTS objectives (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            coordinator_session_id TEXT NOT NULL,
            delivery_session_id TEXT NOT NULL,
            parent_objective_id TEXT,
            source_event_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            stated_objective TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision >= 1),
            generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
            status TEXT NOT NULL CHECK(status IN ('active', 'paused', 'blocked', 'completed', 'cancelled', 'failed')),
            status_reason TEXT,
            wait_condition_json TEXT,
            completion_intent_json TEXT,
            active_evaluation_id TEXT,
            evaluation_lease_expires_at TEXT,
            continuation_sequence INTEGER NOT NULL DEFAULT 0 CHECK(continuation_sequence >= 0),
            token_budget INTEGER,
            tokens_used INTEGER NOT NULL DEFAULT 0 CHECK(tokens_used >= 0),
            time_used_seconds INTEGER NOT NULL DEFAULT 0 CHECK(time_used_seconds >= 0),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id),
            FOREIGN KEY(coordinator_session_id) REFERENCES sessions(id),
            FOREIGN KEY(delivery_session_id) REFERENCES sessions(id),
            FOREIGN KEY(parent_objective_id) REFERENCES objectives(id)
        );
        CREATE INDEX IF NOT EXISTS idx_objectives_context_status_updated
            ON objectives(context_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_objectives_coordinator_status
            ON objectives(coordinator_session_id, status);
        CREATE INDEX IF NOT EXISTS idx_objectives_delivery_status
            ON objectives(delivery_session_id, status);
        CREATE INDEX IF NOT EXISTS idx_objectives_recoverable_created
            ON objectives(created_at, id)
            WHERE status IN ('active', 'paused', 'blocked')
               OR active_evaluation_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS session_message_requests (
            session_id TEXT NOT NULL,
            client_message_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            request_fingerprint TEXT,
            created_at TEXT NOT NULL,
            PRIMARY KEY(session_id, client_message_id),
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_session_message_requests_session_created
            ON session_message_requests(session_id, created_at DESC, event_id DESC);

        CREATE TABLE IF NOT EXISTS thread_activations (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            trigger_event_id TEXT NOT NULL UNIQUE,
            trigger_sequence INTEGER NOT NULL CHECK(trigger_sequence >= 0),
            trigger_kind TEXT NOT NULL,
            parent_activation_id TEXT,
            root_turn_id TEXT NOT NULL,
            context_snapshot_version INTEGER,
            model_alias TEXT,
            reasoning_effort TEXT,
            admission_rank INTEGER NOT NULL DEFAULT 3 CHECK(admission_rank BETWEEN 0 AND 4),
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'cancelled', 'failed')),
            claimed_by TEXT,
            lease_expires_at TEXT,
            dialogue_lane_released_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(parent_activation_id) REFERENCES thread_activations(id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_activations_session_status
            ON thread_activations(session_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_thread_activations_context_status
            ON thread_activations(context_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_thread_activations_context_updated
            ON thread_activations(context_id, updated_at DESC, id);
        CREATE INDEX IF NOT EXISTS idx_thread_activations_context_active_created
            ON thread_activations(context_id, created_at, id)
            WHERE status IN ('queued', 'running');
        CREATE INDEX IF NOT EXISTS idx_thread_activations_active_updated
            ON thread_activations(updated_at DESC, id)
            WHERE status IN ('queued', 'running');
        CREATE INDEX IF NOT EXISTS idx_thread_activations_lease
            ON thread_activations(status, lease_expires_at);
        CREATE INDEX IF NOT EXISTS idx_thread_activations_root_turn
            ON thread_activations(root_turn_id, updated_at);

        CREATE TABLE IF NOT EXISTS evaluation_outcomes (
            activation_id TEXT NOT NULL PRIMARY KEY,
            session_id TEXT NOT NULL,
            disposition TEXT NOT NULL,
            event_id TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            FOREIGN KEY(activation_id) REFERENCES thread_activations(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS threads (
            id TEXT PRIMARY KEY,
            response_annotations TEXT NOT NULL DEFAULT 'off' CHECK(response_annotations IN ('off', 'on')),
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            root_turn_id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL CHECK(kind IN ('dialogue_turn', 'execution', 'delivery')),
            status TEXT NOT NULL CHECK(status IN ('open', 'completed', 'failed', 'cancelled')),
            control_state TEXT NOT NULL DEFAULT 'active' CHECK(control_state IN ('active', 'paused')),
            executor_kind TEXT NOT NULL,
            executor_id TEXT,
            target_id TEXT,
            lifetime TEXT NOT NULL DEFAULT 'durable'
                CHECK(lifetime IN ('attached', 'durable', 'disposable')),
            supervisor_kind TEXT NOT NULL DEFAULT 'legacy'
                CHECK(supervisor_kind IN ('thread', 'evaluation', 'objective', 'runtime', 'none', 'legacy')),
            supervisor_id TEXT,
            supervision_generation INTEGER NOT NULL DEFAULT 1
                CHECK(supervision_generation >= 1),
            origin_evaluation_id TEXT,
            parent_thread_id TEXT,
            thread_group_id TEXT,
            completion_contract_json TEXT NOT NULL DEFAULT '{}',
            result_text TEXT,
            result_event_id TEXT,
            delivery_status TEXT NOT NULL DEFAULT 'none' CHECK(delivery_status IN ('none', 'pending', 'deferred', 'delivered')),
            delivery_event_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_threads_context_status
            ON threads(context_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_threads_context_updated
            ON threads(context_id, updated_at DESC, id);
        CREATE INDEX IF NOT EXISTS idx_threads_context_open_created
            ON threads(context_id, created_at, id) WHERE status = 'open';
        CREATE INDEX IF NOT EXISTS idx_threads_open_updated
            ON threads(updated_at DESC, id) WHERE status = 'open';
        CREATE INDEX IF NOT EXISTS idx_threads_session_delivery
            ON threads(session_id, delivery_status, updated_at);
        CREATE INDEX IF NOT EXISTS idx_threads_session_status
            ON threads(session_id, status, updated_at DESC);

        CREATE TABLE IF NOT EXISTS execution_targets (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            owner_principal_id TEXT,
            provider_node_id TEXT,
            kind TEXT NOT NULL CHECK(kind IN (
                'in_process_local', 'edge_node', 'managed_ssh', 'managed_cloud_worker'
            )),
            name TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('online', 'offline', 'disabled')),
            platform TEXT,
            workspace_root TEXT,
            capabilities_json TEXT NOT NULL DEFAULT '[]',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            policy_digest TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_seen_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_execution_targets_owner_status
            ON execution_targets(owner_principal_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_execution_targets_provider_status
            ON execution_targets(provider_node_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_execution_targets_kind_provider_status
            ON execution_targets(kind, provider_node_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_browser_targets_by_session
            ON execution_targets(owner_principal_id, json_extract(metadata_json, '$.session_id'), last_seen_at DESC, id)
            WHERE id LIKE 'browser-edge-%' AND status = 'online';

        CREATE TABLE IF NOT EXISTS execution_target_authorizations (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            target_id TEXT NOT NULL,
            owner_principal_id TEXT NOT NULL,
            scope TEXT NOT NULL CHECK(scope IN ('agent', 'context', 'thread')),
            scope_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            revoked_at TEXT,
            revoke_reason TEXT,
            UNIQUE(target_id, owner_principal_id, scope, scope_id),
            FOREIGN KEY(target_id) REFERENCES execution_targets(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_target_authorizations_lookup
            ON execution_target_authorizations(target_id, owner_principal_id, status, scope, scope_id);

        CREATE TABLE IF NOT EXISTS execution_nodes (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            owner_principal_id TEXT NOT NULL,
            name TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('online', 'offline', 'revoked')),
            device_key_fingerprint TEXT NOT NULL,
            device_public_key TEXT NOT NULL DEFAULT '',
            device_token_hash TEXT NOT NULL,
            device_token_expires_at TEXT,
            protocol_version INTEGER NOT NULL,
            platform TEXT,
            capabilities_json TEXT NOT NULL DEFAULT '[]',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_seen_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_execution_nodes_owner_status
            ON execution_nodes(owner_principal_id, status, updated_at DESC);

        CREATE TABLE IF NOT EXISTS execution_node_pairing_codes (
            code_hash TEXT PRIMARY KEY,
            owner_principal_id TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            consumed_at TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS execution_node_challenges (
            id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            nonce_hash TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            consumed_at TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(node_id) REFERENCES execution_nodes(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_execution_node_challenges_node_expiry
            ON execution_node_challenges(node_id, expires_at);

        CREATE TABLE IF NOT EXISTS execution_jobs (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            activation_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            target_id TEXT NOT NULL DEFAULT 'target-default',
            tool_call_id TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            request_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN (
                'queued', 'waiting_approval', 'running', 'succeeded',
                'failed', 'cancelled', 'lost'
            )),
            retry_safety TEXT NOT NULL CHECK(retry_safety IN (
                'idempotent', 'reconcile_required', 'at_most_once'
            )),
            claimed_by TEXT,
            claim_token TEXT,
            lease_expires_at TEXT,
            heartbeat_at TEXT,
            approval_ref TEXT,
            side_effect_started_at TEXT,
            cancel_requested_at TEXT,
            cancel_reason TEXT,
            progress_ref TEXT,
            checkpoint_generation INTEGER CHECK(checkpoint_generation IS NULL OR checkpoint_generation >= 1),
            checkpoint_due_at TEXT,
            result_event_id TEXT,
            result_refs_json TEXT NOT NULL DEFAULT '[]',
            error TEXT,
            exit_code INTEGER,
            created_at TEXT NOT NULL,
            started_at TEXT,
            updated_at TEXT NOT NULL,
            finished_at TEXT,
            UNIQUE(activation_id, tool_call_id),
            FOREIGN KEY(activation_id) REFERENCES thread_activations(id) ON DELETE CASCADE,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(target_id) REFERENCES execution_targets(id)
        );
        CREATE INDEX IF NOT EXISTS idx_execution_jobs_queue
            ON execution_jobs(status, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_execution_jobs_context_status
            ON execution_jobs(context_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_execution_jobs_context_active_created
            ON execution_jobs(context_id, created_at, id)
            WHERE status IN ('queued', 'waiting_approval', 'running');
        CREATE INDEX IF NOT EXISTS idx_execution_jobs_thread_status
            ON execution_jobs(thread_id, status, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_execution_jobs_thread_history
            ON execution_jobs(thread_id, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_execution_jobs_tool_status
            ON execution_jobs(tool_name, status, created_at, id);
        -- idx_execution_jobs_target_status is intentionally created by
        -- migrate_execution_targets after legacy execution_jobs tables have
        -- received target_id. Creating it in the base DDL would make startup
        -- fail before the additive migration can run.
        CREATE INDEX IF NOT EXISTS idx_execution_jobs_lease
            ON execution_jobs(status, lease_expires_at, id);
        CREATE TRIGGER IF NOT EXISTS execution_jobs_terminal_status_is_irreversible
        BEFORE UPDATE OF status ON execution_jobs
        WHEN OLD.status IN ('succeeded', 'failed', 'cancelled', 'lost')
             AND NEW.status <> OLD.status
        BEGIN
            SELECT RAISE(ABORT, 'execution job terminal status is irreversible');
        END;

        CREATE TABLE IF NOT EXISTS plan_executions (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            activation_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            tool_call_id TEXT NOT NULL,
            objective_id TEXT,
            objective_evaluation_id TEXT,
            harness_id TEXT,
            harness_version TEXT,
            source_artifact_hash TEXT NOT NULL,
            ir_schema_version INTEGER NOT NULL CHECK(ir_schema_version >= 1),
            program_json TEXT NOT NULL,
            state_json TEXT NOT NULL,
            budget_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN (
                'queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'
            )),
            pending_kind TEXT CHECK(pending_kind IN (
                'execution_job', 'action_group', 'evaluation', 'plan_execution'
            )),
            pending_id TEXT,
            claimed_by TEXT,
            claim_token TEXT,
            lease_expires_at TEXT,
            result_json TEXT,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            finished_at TEXT,
            UNIQUE(activation_id, tool_call_id),
            FOREIGN KEY(activation_id) REFERENCES thread_activations(id) ON DELETE CASCADE,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            CHECK((status = 'waiting' AND pending_kind IS NOT NULL AND pending_id IS NOT NULL)
               OR (status <> 'waiting' AND pending_kind IS NULL AND pending_id IS NULL))
        );
        CREATE INDEX IF NOT EXISTS idx_plan_executions_queue
            ON plan_executions(status, lease_expires_at, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_plan_executions_context_status
            ON plan_executions(context_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_plan_executions_pending
            ON plan_executions(pending_kind, pending_id)
            WHERE status = 'waiting';
        CREATE INDEX IF NOT EXISTS idx_plan_executions_wait_kind
            ON plan_executions(pending_kind, updated_at DESC, id)
            WHERE status = 'waiting';
        CREATE TRIGGER IF NOT EXISTS plan_executions_terminal_status_is_irreversible
        BEFORE UPDATE OF status ON plan_executions
        WHEN OLD.status IN ('succeeded', 'failed', 'cancelled')
             AND NEW.status <> OLD.status
        BEGIN
            SELECT RAISE(ABORT, 'plan execution terminal status is irreversible');
        END;

        CREATE TABLE IF NOT EXISTS edge_execution_commands (
            job_id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            target_id TEXT NOT NULL,
            provider_node_id TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            arguments TEXT NOT NULL,
            route_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN (
                'queued', 'claimed', 'succeeded', 'failed',
                'cancel_requested', 'cancelled', 'lost'
            )),
            claimed_by TEXT,
            claim_token TEXT,
            lease_expires_at TEXT,
            heartbeat_at TEXT,
            side_effect_started_at TEXT,
            progress TEXT,
            output TEXT,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            finished_at TEXT,
            FOREIGN KEY(job_id) REFERENCES execution_jobs(id) ON DELETE CASCADE,
            FOREIGN KEY(target_id) REFERENCES execution_targets(id),
            FOREIGN KEY(provider_node_id) REFERENCES execution_nodes(id)
        );
        CREATE INDEX IF NOT EXISTS idx_edge_commands_node_queue
            ON edge_execution_commands(provider_node_id, status, created_at, job_id);
        CREATE INDEX IF NOT EXISTS idx_edge_commands_lease
            ON edge_execution_commands(status, lease_expires_at, job_id);
        CREATE TRIGGER IF NOT EXISTS edge_commands_terminal_status_is_irreversible
        BEFORE UPDATE OF status ON edge_execution_commands
        WHEN OLD.status IN ('succeeded', 'failed', 'cancelled', 'lost')
             AND NEW.status <> OLD.status
        BEGIN
            SELECT RAISE(ABORT, 'edge command terminal status is irreversible');
        END;

        CREATE TABLE IF NOT EXISTS edge_command_output_chunks (
            job_id TEXT NOT NULL,
            sequence INTEGER NOT NULL CHECK(sequence >= 1),
            stream TEXT NOT NULL CHECK(stream IN ('stdout', 'stderr')),
            text TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY(job_id, sequence),
            FOREIGN KEY(job_id) REFERENCES edge_execution_commands(job_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_edge_output_job_sequence
            ON edge_command_output_chunks(job_id, sequence);

        CREATE TABLE IF NOT EXISTS action_groups (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            activation_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            assistant_call_event_id TEXT NOT NULL UNIQUE,
            objective_id TEXT,
            objective_evaluation_id TEXT,
            objective_revision INTEGER,
            status TEXT NOT NULL CHECK(status IN ('running', 'settled', 'cancelled', 'lost')),
            member_count INTEGER NOT NULL CHECK(member_count >= 2),
            terminal_member_count INTEGER NOT NULL DEFAULT 0
                CHECK(terminal_member_count >= 0 AND terminal_member_count <= member_count),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            settled_at TEXT,
            FOREIGN KEY(activation_id) REFERENCES thread_activations(id) ON DELETE CASCADE,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(objective_id) REFERENCES objectives(id)
        );
        CREATE INDEX IF NOT EXISTS idx_action_groups_context_status
            ON action_groups(context_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_action_groups_session_status
            ON action_groups(session_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_action_groups_activation
            ON action_groups(activation_id, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_action_groups_running_recovery
            ON action_groups(created_at, id) WHERE status = 'running';

        CREATE TABLE IF NOT EXISTS action_group_members (
            group_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
            tool_call_id TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            execution_job_id TEXT,
            status TEXT NOT NULL CHECK(status IN (
                'pending', 'succeeded', 'failed', 'cancelled', 'lost', 'skipped'
            )),
            result_event_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(group_id, tool_call_id),
            UNIQUE(group_id, ordinal),
            FOREIGN KEY(group_id) REFERENCES action_groups(id) ON DELETE CASCADE,
            FOREIGN KEY(execution_job_id) REFERENCES execution_jobs(id),
            FOREIGN KEY(result_event_id) REFERENCES events(id),
            CHECK(
                (status = 'pending' AND result_event_id IS NULL)
                OR (status <> 'pending' AND result_event_id IS NOT NULL)
            )
        );
        CREATE INDEX IF NOT EXISTS idx_action_group_members_group_status
            ON action_group_members(group_id, status, ordinal);

        CREATE TABLE IF NOT EXISTS approval_requests (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            job_id TEXT NOT NULL,
            request_digest TEXT NOT NULL,
            policy_digest TEXT NOT NULL,
            action_json TEXT NOT NULL,
            requested_json TEXT NOT NULL,
            justification TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN (
                'pending_auto', 'pending_human', 'allowed', 'denied', 'cancelled'
            )),
            rationale TEXT,
            risk_tags_json TEXT NOT NULL DEFAULT '[]',
            grant_id TEXT,
            grant_consumed_at TEXT,
            consumed_by_claim_token TEXT,
            cancel_reason TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            decided_at TEXT,
            cancelled_at TEXT,
            UNIQUE(job_id, request_digest, policy_digest),
            FOREIGN KEY(job_id) REFERENCES execution_jobs(id) ON DELETE CASCADE,
            CHECK(
                (status = 'allowed' AND grant_id IS NOT NULL)
                OR (status <> 'allowed' AND grant_id IS NULL)
            ),
            CHECK(
                (grant_consumed_at IS NULL AND consumed_by_claim_token IS NULL)
                OR (grant_consumed_at IS NOT NULL AND consumed_by_claim_token IS NOT NULL)
            )
        );
        CREATE INDEX IF NOT EXISTS idx_approval_requests_status
            ON approval_requests(status, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_approval_requests_job
            ON approval_requests(job_id, created_at, id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_requests_one_active_per_job
            ON approval_requests(job_id)
            WHERE status IN ('pending_auto', 'pending_human', 'allowed');
        CREATE TRIGGER IF NOT EXISTS approval_terminal_status_is_irreversible
        BEFORE UPDATE OF status ON approval_requests
        WHEN OLD.status IN ('denied', 'cancelled') AND NEW.status <> OLD.status
        BEGIN
            SELECT RAISE(ABORT, 'approval terminal status is irreversible');
        END;

        CREATE TABLE IF NOT EXISTS capability_leases (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            principal_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            scope TEXT NOT NULL DEFAULT 'thread' CHECK(scope IN ('thread', 'objective', 'session', 'principal')),
            session_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            target_id TEXT NOT NULL,
            capabilities_json TEXT NOT NULL,
            requested_json TEXT NOT NULL,
            policy_digest TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
            issued_by_approval_id TEXT,
            issued_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            revoked_at TEXT,
            revoke_reason TEXT,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(target_id) REFERENCES execution_targets(id),
            FOREIGN KEY(issued_by_approval_id) REFERENCES approval_requests(id)
        );
        CREATE INDEX IF NOT EXISTS idx_capability_leases_approval
            ON capability_leases(issued_by_approval_id);

        CREATE TABLE IF NOT EXISTS thread_signals (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            thread_generation INTEGER NOT NULL DEFAULT 1 CHECK(thread_generation >= 1),
            event_id TEXT NOT NULL UNIQUE,
            principal_id TEXT,
            sequence INTEGER NOT NULL CHECK(sequence >= 0),
            kind TEXT NOT NULL,
            parent_activation_id TEXT,
            status TEXT NOT NULL CHECK(status IN ('pending', 'claimed', 'acknowledged')),
            created_at TEXT NOT NULL,
            claimed_at TEXT,
            acknowledged_at TEXT,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE,
            FOREIGN KEY(parent_activation_id) REFERENCES thread_activations(id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_signals_thread_status_sequence
            ON thread_signals(thread_id, status, sequence, id);
        CREATE INDEX IF NOT EXISTS idx_thread_signals_status_sequence
            ON thread_signals(status, sequence, id);

        CREATE TABLE IF NOT EXISTS activation_signals (
            activation_id TEXT NOT NULL,
            signal_id TEXT NOT NULL UNIQUE,
            ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
            PRIMARY KEY(activation_id, ordinal),
            FOREIGN KEY(activation_id) REFERENCES thread_activations(id) ON DELETE CASCADE,
            FOREIGN KEY(signal_id) REFERENCES thread_signals(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_activation_signals_signal
            ON activation_signals(signal_id);

        CREATE TABLE IF NOT EXISTS schedules (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            thread_id TEXT NOT NULL,
            source_turn_id TEXT NOT NULL,
            intent TEXT NOT NULL,
            model_alias TEXT,
            status TEXT NOT NULL CHECK(status IN ('queued', 'paused', 'dispatched', 'completed', 'cancelled')),
            not_before TEXT,
            interval_seconds INTEGER CHECK(interval_seconds IS NULL OR interval_seconds > 0),
            dependency_thread_ids_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_schedules_due
            ON schedules(status, not_before, created_at);
        CREATE TRIGGER IF NOT EXISTS schedules_terminal_status_is_irreversible
        BEFORE UPDATE OF status ON schedules
        WHEN OLD.status IN ('completed', 'cancelled') AND NEW.status <> OLD.status
        BEGIN
            SELECT RAISE(ABORT, 'scheduled intent terminal status is irreversible');
        END;

        CREATE TABLE IF NOT EXISTS schedule_dependencies (
            schedule_id TEXT NOT NULL,
            dependency_thread_id TEXT NOT NULL,
            PRIMARY KEY(schedule_id, dependency_thread_id),
            FOREIGN KEY(schedule_id) REFERENCES schedules(id) ON DELETE CASCADE,
            FOREIGN KEY(dependency_thread_id) REFERENCES threads(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_schedule_dependencies_thread
            ON schedule_dependencies(dependency_thread_id, schedule_id);

        CREATE TABLE IF NOT EXISTS scheduler_dependencies (
            id TEXT PRIMARY KEY,
            owner_kind TEXT NOT NULL CHECK(owner_kind IN ('objective', 'thread', 'plan', 'schedule', 'delivery')),
            owner_id TEXT NOT NULL,
            owner_generation INTEGER NOT NULL CHECK(owner_generation > 0),
            dependency_kind TEXT NOT NULL CHECK(dependency_kind IN ('thread', 'thread_group', 'tool_task', 'delegation', 'timer', 'permission', 'user_input', 'external_event', 'resource')),
            dependency_id TEXT NOT NULL,
            dependency_generation INTEGER NOT NULL CHECK(dependency_generation > 0),
            required INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL CHECK(status IN ('pending', 'satisfied', 'cancelled')),
            metadata_json TEXT NOT NULL DEFAULT '{}',
            satisfied_by_event_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            satisfied_at TEXT,
            UNIQUE(owner_kind, owner_id, owner_generation, dependency_kind, dependency_id, dependency_generation),
            FOREIGN KEY(satisfied_by_event_id) REFERENCES events(id)
        );
        CREATE INDEX IF NOT EXISTS idx_scheduler_dependencies_owner
            ON scheduler_dependencies(owner_kind, owner_id, owner_generation, status, required);
        CREATE INDEX IF NOT EXISTS idx_scheduler_dependencies_fact
            ON scheduler_dependencies(dependency_kind, dependency_id, dependency_generation, status);
        CREATE INDEX IF NOT EXISTS idx_scheduler_thread_pending_projection
            ON scheduler_dependencies(owner_id, dependency_kind)
            WHERE owner_kind = 'thread' AND status = 'pending';

        CREATE TABLE IF NOT EXISTS thread_groups (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            supervisor_kind TEXT NOT NULL,
            supervisor_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            policy TEXT NOT NULL,
            required_count INTEGER NOT NULL,
            terminal_count INTEGER NOT NULL DEFAULT 0,
            successful_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            completion_contract_json TEXT NOT NULL DEFAULT '{}',
            terminal_summary_json TEXT NOT NULL DEFAULT '{}',
            barrier_event_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            satisfied_at TEXT,
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_thread_groups_supervisor
            ON thread_groups(supervisor_kind, supervisor_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_thread_groups_context_status
            ON thread_groups(context_id, status, created_at);

        CREATE TABLE IF NOT EXISTS thread_group_members (
            group_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            required INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'pending',
            outcome_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(group_id, ordinal),
            UNIQUE(group_id, thread_id),
            FOREIGN KEY(group_id) REFERENCES thread_groups(id) ON DELETE CASCADE,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_thread_group_members_group_status
            ON thread_group_members(group_id, status, ordinal);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_group_members_pending_thread
            ON thread_group_members(thread_id) WHERE status = 'pending';

        CREATE TABLE IF NOT EXISTS thread_outcomes (
            thread_id TEXT PRIMARY KEY,
            outcome_id TEXT NOT NULL UNIQUE,
            thread_generation INTEGER NOT NULL DEFAULT 1,
            root_turn_id TEXT NOT NULL UNIQUE,
            activation_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            terminal_kind TEXT NOT NULL DEFAULT 'completed',
            disposition TEXT NOT NULL,
            event_id TEXT NOT NULL UNIQUE,
            summary TEXT,
            artifact_refs_json TEXT NOT NULL DEFAULT '[]',
            evidence_refs_json TEXT NOT NULL DEFAULT '[]',
            check_results_json TEXT NOT NULL DEFAULT '{}',
            unresolved_failures_json TEXT NOT NULL DEFAULT '[]',
            terminal_event_sequence INTEGER,
            created_at TEXT NOT NULL,
            delivered_at TEXT,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(activation_id) REFERENCES thread_activations(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        "#;

        if has_guard {
            // A guarded pre-principal database passed the opening fence with
            // its original manifest. Add the new table and all its writer
            // checks atomically. Never accept an already divergent manifest.
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
            let add_policies = !sqlite_table_exists(&mut *tx, "principal_policies").await?;
            sqlx::query(ddl).execute(&mut *tx).await?;
            if add_policies {
                crate::session_io::fence::reconcile_sqlite_migration(
                    &mut tx,
                    session_io,
                    &[],
                    &[],
                    &["principal_policies"],
                )
                .await?;
            }
            tx.commit().await?;
        } else {
            sqlx::query(ddl).execute(&pool).await?;
        }
        let mut provider_policy_migration = begin_immediate_sqlite_transaction(&pool).await?;
        for column in ["input_modalities_json", "media_endpoint_hash"] {
            let present: i64 = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('provider_model_catalog') WHERE name = ?)",
            ).bind(column).fetch_one(&mut *provider_policy_migration).await?;
            if present == 0 {
                sqlx::query(&format!(
                    "ALTER TABLE provider_model_catalog ADD COLUMN {column} TEXT"
                ))
                .execute(&mut *provider_policy_migration)
                .await?;
            }
        }
        let provider_policy_columns =
            sqlx::query("PRAGMA table_info(agent_provider_binding_scopes)")
                .fetch_all(&mut *provider_policy_migration)
                .await?;
        for (name, definition) in [
            (
                "mode",
                "TEXT NOT NULL DEFAULT 'restricted' CHECK(mode IN ('inherit', 'restricted'))",
            ),
            ("excluded_accounts_json", "TEXT NOT NULL DEFAULT '[]'"),
        ] {
            if !provider_policy_columns
                .iter()
                .any(|row| row.get::<String, _>("name") == name)
            {
                sqlx::query(&format!(
                    "ALTER TABLE agent_provider_binding_scopes ADD COLUMN {name} {definition}"
                ))
                .execute(&mut *provider_policy_migration)
                .await?;
            }
        }
        provider_policy_migration.commit().await?;

        let capability_lease_columns = sqlx::query("PRAGMA table_info(capability_leases)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        if !capability_lease_columns.contains("scope") {
            sqlx::query(
                "ALTER TABLE capability_leases ADD COLUMN scope TEXT NOT NULL DEFAULT 'thread'",
            )
            .execute(&pool)
            .await?;
        }
        if !capability_lease_columns.contains("session_id") {
            sqlx::query("ALTER TABLE capability_leases ADD COLUMN session_id TEXT")
                .execute(&pool)
                .await?;
        }
        sqlx::query(
            r#"UPDATE capability_leases
               SET session_id = (
                   SELECT session_id FROM threads WHERE threads.id = capability_leases.thread_id
               )
               WHERE session_id IS NULL OR session_id = ''"#,
        )
        .execute(&pool)
        .await?;
        let missing_lease_sessions = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM capability_leases WHERE session_id IS NULL OR session_id = ''",
        )
        .fetch_one(&pool)
        .await?;
        if missing_lease_sessions > 0 {
            return Err(format!(
                "{missing_lease_sessions} Capability Lease rows cannot be mapped to an owning Session"
            )
            .into());
        }
        let capability_lease_table_sql = sqlx::query_scalar::<_, String>(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'capability_leases'",
        )
        .fetch_one(&pool)
        .await?;
        if !capability_lease_columns.contains("scope_id")
            || !capability_lease_table_sql.contains("'objective'")
            || !capability_lease_table_sql.contains("'principal'")
        {
            let scope_id_expr = if capability_lease_columns.contains("scope_id") {
                "scope_id"
            } else {
                "CASE WHEN scope = 'session' THEN session_id ELSE thread_id END"
            };
            let mut tx = pool.begin().await?;
            sqlx::query("ALTER TABLE capability_leases RENAME TO capability_leases_legacy_scope")
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                r#"CREATE TABLE capability_leases (
                    id TEXT PRIMARY KEY,
                    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
                    principal_id TEXT NOT NULL,
                    agent_id TEXT NOT NULL,
                    scope TEXT NOT NULL DEFAULT 'thread' CHECK(scope IN ('thread', 'objective', 'session', 'principal')),
                    session_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    scope_id TEXT NOT NULL,
                    target_id TEXT NOT NULL,
                    capabilities_json TEXT NOT NULL,
                    requested_json TEXT NOT NULL,
                    policy_digest TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
                    issued_by_approval_id TEXT,
                    issued_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    revoked_at TEXT,
                    revoke_reason TEXT,
                    FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
                    FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
                    FOREIGN KEY(target_id) REFERENCES execution_targets(id),
                    FOREIGN KEY(issued_by_approval_id) REFERENCES approval_requests(id)
                )"#,
            )
            .execute(&mut *tx)
            .await?;
            sqlx::query(&format!(
                r#"INSERT INTO capability_leases
                   (id, revision, principal_id, agent_id, scope, session_id, thread_id, scope_id,
                    target_id, capabilities_json, requested_json, policy_digest, status,
                    issued_by_approval_id, issued_at, expires_at, updated_at, revoked_at, revoke_reason)
                   SELECT id, revision, principal_id, agent_id, scope, session_id, thread_id,
                          {scope_id_expr},
                          target_id, capabilities_json, requested_json, policy_digest, status,
                          issued_by_approval_id, issued_at, expires_at, updated_at, revoked_at, revoke_reason
                   FROM capability_leases_legacy_scope"#
            ))
            .execute(&mut *tx)
            .await?;
            sqlx::query("DROP TABLE capability_leases_legacy_scope")
                .execute(&mut *tx)
                .await?;
            if has_guard {
                crate::session_io::fence::guard_rebuilt_sqlite_leases(&mut tx, session_io).await?;
            }
            tx.commit().await?;
        }
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_capability_leases_scope
               ON capability_leases(principal_id, scope, scope_id, target_id, status, expires_at)"#,
        )
        .execute(&pool)
        .await?;
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_capability_leases_session_scope
               ON capability_leases(principal_id, agent_id, session_id, target_id, status, expires_at)"#,
        )
        .execute(&pool)
        .await?;
        // Recreate this after a legacy table rebuild. SQLite carries the old
        // index across RENAME and drops it with the legacy table, so the
        // earlier monolithic DDL cannot guarantee it still exists here.
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_capability_leases_approval
               ON capability_leases(issued_by_approval_id)"#,
        )
        .execute(&pool)
        .await?;
        let context_columns = sqlx::query("PRAGMA table_info(cognitive_contexts)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        if !context_columns.contains("requested_hard_token_limit") {
            sqlx::query(
                "ALTER TABLE cognitive_contexts ADD COLUMN requested_hard_token_limit INTEGER",
            )
            .execute(&pool)
            .await?;
        }
        if !context_columns.contains("token_budget_revision") {
            sqlx::query(
                "ALTER TABLE cognitive_contexts ADD COLUMN token_budget_revision INTEGER NOT NULL DEFAULT 0 CHECK(token_budget_revision >= 0)",
            )
            .execute(&pool)
            .await?;
        }
        let message_request_columns = sqlx::query("PRAGMA table_info(session_message_requests)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        if !message_request_columns.contains("request_fingerprint") {
            sqlx::query("ALTER TABLE session_message_requests ADD COLUMN request_fingerprint TEXT")
                .execute(&pool)
                .await?;
        }
        let work_assignment_columns = sqlx::query("PRAGMA table_info(work_assignments)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        if !work_assignment_columns.contains("lease_expires_at") {
            sqlx::query("ALTER TABLE work_assignments ADD COLUMN lease_expires_at TEXT")
                .execute(&pool)
                .await?;
            sqlx::query(
                "UPDATE work_assignments SET lease_expires_at = updated_at WHERE lease_expires_at IS NULL",
            )
            .execute(&pool)
            .await?;
        }
        migrate_execution_targets(&pool).await?;
        migrate_edge_execution(&pool).await?;
        migrate_execution_job_checkpoints(&pool).await?;
        for (table, column) in [
            ("thread_activations", "initiating_principal_id"),
            ("thread_activations", "dialogue_lane_released_at"),
            ("threads", "initiating_principal_id"),
            ("thread_signals", "principal_id"),
            ("execution_jobs", "initiating_principal_id"),
            ("threads", "target_id"),
        ] {
            let columns = sqlx::query(&format!("PRAGMA table_info({table})"))
                .fetch_all(&pool)
                .await?
                .into_iter()
                .map(|row| row.get::<String, _>("name"))
                .collect::<std::collections::HashSet<_>>();
            if !columns.contains(column) {
                sqlx::query(&format!("ALTER TABLE {table} ADD COLUMN {column} TEXT"))
                    .execute(&pool)
                    .await?;
            }
        }
        // Legacy stores may not have initiating_principal_id until the additive
        // migration above. Creating this in base DDL would prevent their reopen.
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_execution_jobs_reader_history ON execution_jobs(session_id, context_id, initiating_principal_id, created_at, id)")
            .execute(&pool)
            .await?;
        for table in ["threads", "thread_activations"] {
            let columns = sqlx::query(&format!("PRAGMA table_info({table})"))
                .fetch_all(&pool)
                .await?
                .into_iter()
                .map(|row| row.get::<String, _>("name"))
                .collect::<std::collections::HashSet<_>>();
            if !columns.contains("generation") {
                sqlx::query(&format!(
                    "ALTER TABLE {table} ADD COLUMN generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1)"
                ))
                .execute(&pool)
                .await?;
            }
        }
        let thread_columns = sqlx::query("PRAGMA table_info(threads)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        if !thread_columns.contains("control_state") {
            sqlx::query(
                "ALTER TABLE threads ADD COLUMN control_state TEXT NOT NULL DEFAULT 'active' CHECK(control_state IN ('active', 'paused'))",
            )
            .execute(&pool)
            .await?;
        }
        for (column, definition) in [
            ("response_annotations", "TEXT NOT NULL DEFAULT 'off' CHECK(response_annotations IN ('off', 'on'))"),
            (
                "lifetime",
                "TEXT NOT NULL DEFAULT 'durable' CHECK(lifetime IN ('attached', 'durable', 'disposable'))",
            ),
            (
                "supervisor_kind",
                "TEXT NOT NULL DEFAULT 'legacy' CHECK(supervisor_kind IN ('thread', 'evaluation', 'objective', 'runtime', 'none', 'legacy'))",
            ),
            ("supervisor_id", "TEXT"),
            (
                "supervision_generation",
                "INTEGER NOT NULL DEFAULT 1 CHECK(supervision_generation >= 1)",
            ),
            ("origin_evaluation_id", "TEXT"),
            ("parent_thread_id", "TEXT"),
            ("thread_group_id", "TEXT"),
            ("completion_contract_json", "TEXT NOT NULL DEFAULT '{}'"),
        ] {
            if !thread_columns.contains(column) {
                sqlx::query(&format!(
                    "ALTER TABLE threads ADD COLUMN {column} {definition}"
                ))
                .execute(&pool)
                .await?;
            }
        }
        // Objective is a control-plane aggregate, not a Thread kind. Preserve
        // the stable Thread/root identities while correcting previously
        // persisted Objective coordinator rows into primary Execution Threads.
        if !sqlite_migration_applied(&pool, LEGACY_OBJECTIVE_THREAD_KIND_MIGRATION).await? {
            sqlx::query("UPDATE threads SET kind = 'execution' WHERE kind = 'objective'")
                .execute(&pool)
                .await?;
            mark_sqlite_migration(&pool, LEGACY_OBJECTIVE_THREAD_KIND_MIGRATION).await?;
        }
        migrate_thread_supervisor_kind_domain(&pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_threads_family_parent ON threads(context_id, session_id, parent_thread_id, created_at, id)")
            .execute(&pool).await?;
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_threads_supervisor
               ON threads(supervisor_kind, supervisor_id, status, updated_at DESC)"#,
        )
        .execute(&pool)
        .await?;
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_threads_group
               ON threads(thread_group_id, status, updated_at DESC)"#,
        )
        .execute(&pool)
        .await?;
        let signal_columns = sqlx::query("PRAGMA table_info(thread_signals)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        if !signal_columns.contains("thread_generation") {
            sqlx::query(
                "ALTER TABLE thread_signals ADD COLUMN thread_generation INTEGER NOT NULL DEFAULT 1",
            )
            .execute(&pool)
            .await?;
        }
        if !sqlite_migration_applied(&pool, THREAD_SIGNAL_GENERATION_BACKFILL_MIGRATION).await? {
            sqlx::query(
                r#"UPDATE thread_signals
                   SET thread_generation = COALESCE(
                       (SELECT generation FROM threads WHERE threads.id = thread_signals.thread_id),
                       1
                   )
                   WHERE thread_generation != COALESCE(
                       (SELECT generation FROM threads WHERE threads.id = thread_signals.thread_id),
                       1
                   )"#,
            )
            .execute(&pool)
            .await?;
            mark_sqlite_migration(&pool, THREAD_SIGNAL_GENERATION_BACKFILL_MIGRATION).await?;
        }
        migrate_thread_group_member_history(&pool).await?;
        migrate_attached_supervision_to_parent_threads(&pool).await?;
        let outcome_columns = sqlx::query("PRAGMA table_info(thread_outcomes)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        for (column, definition) in [
            ("outcome_id", "TEXT"),
            ("thread_generation", "INTEGER NOT NULL DEFAULT 1"),
            ("terminal_kind", "TEXT NOT NULL DEFAULT 'completed'"),
            ("summary", "TEXT"),
            ("artifact_refs_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("evidence_refs_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("check_results_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("unresolved_failures_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("terminal_event_sequence", "INTEGER"),
            ("delivered_at", "TEXT"),
        ] {
            if !outcome_columns.contains(column) {
                sqlx::query(&format!(
                    "ALTER TABLE thread_outcomes ADD COLUMN {column} {definition}"
                ))
                .execute(&pool)
                .await?;
            }
        }
        if !sqlite_migration_applied(&pool, THREAD_OUTCOME_ID_BACKFILL_MIGRATION).await? {
            sqlx::query(
                "UPDATE thread_outcomes SET outcome_id = 'outcome_' || event_id WHERE outcome_id IS NULL OR outcome_id = ''",
            )
            .execute(&pool)
            .await?;
            mark_sqlite_migration(&pool, THREAD_OUTCOME_ID_BACKFILL_MIGRATION).await?;
        }
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_outcomes_outcome_id ON thread_outcomes(outcome_id)",
        )
        .execute(&pool)
        .await?;
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_thread_activations_root_generation_status
               ON thread_activations(root_turn_id, generation, status, updated_at)"#,
        )
        .execute(&pool)
        .await?;
        migrate_runtime_timer_bounded_wait_kinds(&pool).await?;
        migrate_plan_execution_program_wait_kind(&pool).await?;
        migrate_schedule_paused_status(&pool).await?;
        migrate_schedule_dependency_index(&pool).await?;
        if !sqlite_migration_applied(&pool, LEGACY_ACTIVATION_WAIT_STATUS_MIGRATION).await? {
            sqlx::query(
                "UPDATE thread_activations SET status = 'completed' WHERE status IN ('waiting_tool', 'waiting_external')",
            )
            .execute(&pool)
            .await?;
            mark_sqlite_migration(&pool, LEGACY_ACTIVATION_WAIT_STATUS_MIGRATION).await?;
        }
        let mount_columns = sqlx::query("PRAGMA table_info(session_mounts)")
            .fetch_all(&pool)
            .await?;
        let mount_columns = mount_columns
            .iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        let session_columns = sqlx::query("PRAGMA table_info(sessions)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect::<std::collections::HashSet<_>>();
        if !session_columns.contains("model_alias") {
            sqlx::query("ALTER TABLE sessions ADD COLUMN model_alias TEXT")
                .execute(&pool)
                .await?;
        }
        if !session_columns.contains("reasoning_effort") {
            sqlx::query("ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT")
                .execute(&pool)
                .await?;
        }
        if !session_columns.contains("sandbox_mode") {
            sqlx::query(
                "ALTER TABLE sessions ADD COLUMN sandbox_mode TEXT CHECK(sandbox_mode IN ('workspace-write', 'danger-full-access'))",
            )
            .execute(&pool)
            .await?;
        }
        if !session_columns.contains("permission_mode") {
            sqlx::query(
                "ALTER TABLE sessions ADD COLUMN permission_mode TEXT CHECK(permission_mode IN ('request_approval', 'auto_review', 'full_access'))",
            )
            .execute(&pool)
            .await?;
        }
        if !session_columns.contains("default_target_id") {
            sqlx::query("ALTER TABLE sessions ADD COLUMN default_target_id TEXT")
                .execute(&pool)
                .await?;
        }
        if !session_columns.contains("context_sharing") {
            sqlx::query(
                "ALTER TABLE sessions ADD COLUMN context_sharing TEXT NOT NULL DEFAULT 'shared' CHECK(context_sharing IN ('shared', 'isolated'))",
            )
            .execute(&pool)
            .await?;
        }
        for (name, definition) in [
            (
                "attention_state",
                "TEXT NOT NULL DEFAULT 'active' CHECK(attention_state IN ('active', 'retired'))",
            ),
            (
                "attention_revision",
                "INTEGER NOT NULL DEFAULT 0 CHECK(attention_revision >= 0)",
            ),
            ("attention_reason", "TEXT"),
            ("attention_changed_at", "TEXT"),
            ("attention_event_id", "TEXT"),
        ] {
            if !mount_columns.contains(name) {
                sqlx::query(&format!(
                    "ALTER TABLE session_mounts ADD COLUMN {name} {definition}"
                ))
                .execute(&pool)
                .await?;
            }
        }
        // A Session has one authoritative current mount. Older builds did not
        // enforce this physically, so converge any legacy duplicate active
        // rows before installing the invariant. The highest generation remains
        // active; each older row ends when a newer generation was mounted.
        sqlx::query(
            r#"UPDATE session_mounts AS older
               SET unmounted_at = (
                   SELECT newer.mounted_at
                   FROM session_mounts AS newer
                   WHERE newer.session_id = older.session_id
                     AND newer.generation > older.generation
                   ORDER BY newer.generation
                   LIMIT 1
               )
               WHERE older.unmounted_at IS NULL
                 AND EXISTS (
                   SELECT 1
                   FROM session_mounts AS newer
                   WHERE newer.session_id = older.session_id
                     AND newer.generation > older.generation
                 )"#,
        )
        .execute(&pool)
        .await?;
        sqlx::query(
            r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_session_mounts_one_active
               ON session_mounts(session_id)
               WHERE unmounted_at IS NULL"#,
        )
        .execute(&pool)
        .await?;

        // Objective reasons were originally present only in immutable Events.
        // Keep the current-state projection self-contained for
        // product surfaces while preserving those source events.
        let objective_columns = sqlx::query("PRAGMA table_info(objectives)")
            .fetch_all(&pool)
            .await?;
        if !objective_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "initiating_principal_id")
        {
            sqlx::query("ALTER TABLE objectives ADD COLUMN initiating_principal_id TEXT")
                .execute(&pool)
                .await?;
        }

        let activation_columns = sqlx::query("PRAGMA table_info(thread_activations)")
            .fetch_all(&pool)
            .await?;
        if !activation_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "model_alias")
        {
            sqlx::query("ALTER TABLE thread_activations ADD COLUMN model_alias TEXT")
                .execute(&pool)
                .await?;
        }
        if !activation_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "reasoning_effort")
        {
            sqlx::query("ALTER TABLE thread_activations ADD COLUMN reasoning_effort TEXT")
                .execute(&pool)
                .await?;
        }
        if !activation_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "admission_rank")
        {
            sqlx::query(
                "ALTER TABLE thread_activations ADD COLUMN admission_rank INTEGER NOT NULL DEFAULT 3 CHECK(admission_rank BETWEEN 0 AND 4)",
            )
            .execute(&pool)
            .await?;
        }
        let schedule_columns = sqlx::query("PRAGMA table_info(schedules)")
            .fetch_all(&pool)
            .await?;
        if !schedule_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "model_alias")
        {
            sqlx::query("ALTER TABLE schedules ADD COLUMN model_alias TEXT")
                .execute(&pool)
                .await?;
        }
        // Nullable overrides preserve the inheritance behavior of existing work.
        for table in ["threads", "objectives", "schedules"] {
            let columns = sqlx::query(&format!("PRAGMA table_info({table})"))
                .fetch_all(&pool)
                .await?;
            for column in ["model_alias", "reasoning_effort"] {
                if !columns
                    .iter()
                    .any(|row| row.get::<String, _>("name") == column)
                {
                    sqlx::query(&format!("ALTER TABLE {table} ADD COLUMN {column} TEXT"))
                        .execute(&pool)
                        .await?;
                }
            }
        }
        migrate_bounded_read_model(&pool).await?;
        if !objective_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "status_reason")
        {
            sqlx::query("ALTER TABLE objectives ADD COLUMN status_reason TEXT")
                .execute(&pool)
                .await?;
            backfill_objective_status_reasons(&pool).await?;
        }
        if !objective_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "completion_intent_json")
        {
            sqlx::query("ALTER TABLE objectives ADD COLUMN completion_intent_json TEXT")
                .execute(&pool)
                .await?;
        }
        if !objective_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "generation")
        {
            sqlx::query(
                "ALTER TABLE objectives ADD COLUMN generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1)",
            )
            .execute(&pool)
            .await?;
        }

        let delegation_columns = sqlx::query("PRAGMA table_info(delegations)")
            .fetch_all(&pool)
            .await?;
        if !delegation_columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "initiating_principal_id")
        {
            sqlx::query("ALTER TABLE delegations ADD COLUMN initiating_principal_id TEXT")
                .execute(&pool)
                .await?;
        }

        migrate_directory_foreign_keys(&pool).await?;
        migrate_session_projection_sequences(&pool).await?;
        migrate_event_causal_columns(&pool).await?;
        migrate_session_timeline(&pool).await?;
        migrate_session_timeline_text_pages(&pool).await?;
        migrate_recall_projection_schema_and_chunks(&pool).await?;
        migrate_principal_context_encounters(&pool).await?;
        migrate_attention_acknowledgements(&pool).await?;
        custom::migrate(&pool).await?;
        terminal::migrate(&pool).await?;
        backfill_objective_wait_dependencies(&pool).await?;
        sqlx::query(super::activation_approval_wait::TABLE)
            .execute(&pool)
            .await?;
        sqlx::query(super::activation_approval_wait::PLAN_TABLE)
            .execute(&pool)
            .await?;
        sqlx::query(super::activation_approval_wait::INFER_TABLE)
            .execute(&pool)
            .await?;
        sqlx::query(super::activation_approval_wait::INFER_INDEX)
            .execute(&pool)
            .await?;
        sqlx::query(super::objective_approval_wait::TABLE)
            .execute(&pool)
            .await?;
        // Retain the exact assistant-call identity across claim and a second
        // crash. Terminal mutation (including aggregate Thread cancellation)
        // removes it atomically; re-suspension replaces its dependency set.
        let mut checkpoint_schema = pool.begin().await?;
        sqlx::query("DROP VIEW IF EXISTS activation_pending_approval_waits")
            .execute(&mut *checkpoint_schema)
            .await?;
        sqlx::query(&format!(
            "CREATE VIEW activation_pending_approval_waits AS {}",
            super::activation_approval_wait::VIEW_QUERY
        ))
        .execute(&mut *checkpoint_schema)
        .await?;
        sqlx::query("DROP TRIGGER IF EXISTS activation_approval_wait_cleared")
            .execute(&mut *checkpoint_schema)
            .await?;
        sqlx::query(
            r#"CREATE TRIGGER IF NOT EXISTS activation_approval_wait_cleared
            AFTER UPDATE OF status ON thread_activations
            WHEN NEW.status IN ('completed', 'failed', 'cancelled')
            BEGIN
                DELETE FROM activation_approval_waits WHERE activation_id = NEW.id;
                DELETE FROM activation_approval_plan_waits WHERE activation_id = NEW.id;
                DELETE FROM activation_approval_infer_waits WHERE activation_id = NEW.id;
            END"#,
        )
        .execute(&mut *checkpoint_schema)
        .await?;
        checkpoint_schema.commit().await?;
        sqlx::query("CREATE TRIGGER IF NOT EXISTS objective_approval_wait_invalidated AFTER UPDATE OF status, active_evaluation_id, generation ON objectives BEGIN DELETE FROM objective_approval_waits WHERE objective_id = NEW.id AND (NEW.status <> 'active' OR NEW.active_evaluation_id IS NULL OR evaluation_id <> NEW.active_evaluation_id OR objective_generation <> NEW.generation); END")
            .execute(&pool).await?;
        migrate_thread_evaluation_policy_control(&pool).await?;
        crate::memory::directory::index::sqlite(&pool).await?;
        crate::memory::product_page::sqlite(&pool).await?;
        for sql in crate::memory::delegation_page::INDEXES {
            sqlx::query(sql).execute(&pool).await?;
        }
        crate::memory::directory::priority::sqlite(&pool).await?;
        crate::memory::directory::schedule_index::sqlite(&pool).await?;
        crate::memory::directory::approval_index::sqlite(&pool).await?;
        crate::memory::directory::binding_agent::sqlite(&pool).await?;
        crate::memory::recovery::sqlite_scheduler_indexes(&pool).await?;
        for sql in crate::memory::audit_page::INDEXES {
            sqlx::query(sql).execute(&pool).await?;
        }
        sqlx::query(crate::memory::wait_head::INDEX)
            .execute(&pool)
            .await?;
        for sql in crate::memory::job_header::HEADER_INDEXES {
            sqlx::query(sql).execute(&pool).await?;
        }
        sqlx::query(crate::memory::activity_page::LIVE_GOAL_INDEX)
            .execute(&pool)
            .await?;

        if !has_guard {
            let _ = migrate_sqlite_retire_legacy_and_rename_contextdb(&pool, session_io).await?;
        } else {
            let _ = upgraded_pre_batch2;
        }

        let context_db =
            crate::context_db_runtime::ContextDbRuntimeAdapter::attach(pool.clone()).await?;
        mark_sqlite_migration(&pool, BATCH2_CONTEXTDB_MIGRATION).await?;

        migrate_session_projections(&pool, &context_db).await?;
        finalize_recall_frame_rebuild(&pool, &context_db).await?;
        migrate_tool_call_history(&pool, &context_db).await?;
        reindex_readable_assistant_calls(&pool).await?;
        migrate_terminal_delivery_observations(&pool, &context_db).await?;

        // Let SQLite refresh only statistics it considers stale after schema
        // migrations. `PRAGMA optimize` is deliberately bounded and does not
        // rewrite/free database pages like VACUUM.
        sqlx::query("PRAGMA optimize").execute(&pool).await?;

        Ok(Self {
            pool,
            version_workspace: Default::default(),
            message_writer: tokio::sync::Semaphore::new(1),
            event_database_path: if disposable_replica || db_path == ":memory:" {
                None
            } else {
                Some(std::fs::canonicalize(db_path)?)
            },
            event_changes: std::sync::Mutex::new(None),
            edge_command_notify: Arc::new(Notify::new()),
            browser_edge_jobs: tokio::sync::broadcast::channel(128).0,
            context_db,
        })
    }
}

pub(in crate::memory::sqlite) fn runtime_sqlite_pool_options(
    max_connections: u32,
) -> SqlitePoolOptions {
    // SQLx retires connections after 30 minutes (or 10 idle minutes) by default. A long-lived
    // SQLite WAL Runtime does not need server-side session recycling, and synchronized pool
    // turnover repeatedly takes SQLite through its last-detach/first-attach `-shm` lifecycle.
    // On macOS that can expose an mmap page-in window while the WAL index is being truncated and
    // rebuilt, which terminates the process with SIGBUS before Rust can report an error. Keep
    // healthy connections for the Runtime lifetime; SQLx still discards broken connections and
    // `Pool::close()` still closes everything during an orderly shutdown.
    SqlitePoolOptions::new()
        .max_connections(max_connections.max(1))
        .max_lifetime(None)
        .idle_timeout(None)
        .acquire_time_level(log::LevelFilter::Trace)
        .acquire_slow_level(log::LevelFilter::Warn)
        .acquire_slow_threshold(std::time::Duration::from_millis(100))
}

pub(crate) async fn begin_immediate_sqlite_transaction(
    pool: &SqlitePool,
) -> Result<sqlx::Transaction<'static, sqlx::Sqlite>, sqlx::Error> {
    pool.begin_with("BEGIN IMMEDIATE").await
}

super::lanes::lane_migration!(sqlx::Sqlite, true);
super::lanes::lane_projection!(sqlx::Sqlite);
super::lanes::lane_reads!(sqlx::Sqlite);

impl crate::memory::RuntimeStore for SqliteStore {
    fn worker_coordination_mode(&self) -> crate::memory::WorkerCoordinationMode {
        crate::memory::WorkerCoordinationMode::SharedHostLeases
    }
}

#[cfg(test)]
impl SqliteStore {
    /// Creates a complete directory parent for unit-test fixtures before the
    /// Context itself is inserted. Production callers must establish the Agent
    /// explicitly (normally through `create_agent_bundle`); keeping that rule
    /// in tests prevents fixtures from bypassing the same foreign-key contract.
    pub(crate) async fn create_test_context(
        &self,
        context: NewCognitiveContext,
    ) -> Result<CognitiveContextRecord, Box<dyn std::error::Error + Send + Sync>> {
        if self.get_agent(&context.agent_id).await?.is_none() {
            self.create_agent(NewAgent {
                id: context.agent_id.clone(),
                title: context.agent_id.clone(),
                root_context_id: context.id.clone(),
            })
            .await?;
        }
        SessionDirectoryStore::create_context(self, context).await
    }
}

#[cfg(test)]
#[path = "sqlite/tests/lane_query_tests.rs"]
mod lane_query_tests;
#[cfg(test)]
mod tests;
