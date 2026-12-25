//! PostgreSQL service-store foundation.
//!
//! This module is growing from the Context transaction authority outward:
//! immutable Events, Mind Projection/head CAS, snapshots, Session attention,
//! physical Timer leases, scheduler control-plane state and Objective
//! evaluation leases have complete PostgreSQL semantics. Selection remains an
//! explicit product configuration; merely defining a PostgreSQL URL never
//! changes the active backend.

mod stage_catalog;
pub(in crate::memory::postgres) use crate::context_store::{
    ContextStateCommit, ContextStateHead, ContextStateRecord,
};
pub(in crate::memory::postgres) use crate::event::Event;
pub(in crate::memory::postgres) use crate::memory::{
    causal_payload_string, AttentionAcknowledgementRecord, CognitiveClockStore,
    ContextActivationCausalitySnapshot, ContextCapabilityBindingMutation,
    ContextCapabilityBindingRecord, ContextCapabilityBindingStore, ContextCognitiveClock,
    ContextEncodingStateSnapshot, ContextExecutionResourcesSnapshot,
    ContextRuntimeDirectoryRequest, ContextRuntimeDirectorySnapshot,
    ContextRuntimeSchedulerSnapshot, ContextRuntimeSessionExclusions, ContextRuntimeSnapshotStore,
    ContextStateSummary, ContextStore, EventAppend, EventStore, MindSnapshotRecord, NewObjective,
    NewRuntimeTimer, NewThread, NewWorkAssignment, ObjectiveCompletionIntent, ObjectiveMutation,
    ObjectiveReadinessCounts, ObjectiveRecord, ObjectiveRecoveryCursor, ObjectiveStatus,
    ObjectiveStore, ObjectiveWaitCondition, ObjectiveWaitProvenance, ProviderAccountAffinityRecord,
    ProviderAccountStateMutation, ProviderAccountStateRecord, ProviderAccountStateStore,
    ProviderAccountStatus, ProviderModelCatalogRecord, ProviderModelCatalogStore,
    ProviderRefreshLeaseRecord, ProviderRouteAccountStateRecord, QueryFilter, RecallDocument,
    RecallDocumentKind, RecallDocumentSearchRequest, RecallIndexAudit, RecallIndexCapability,
    RecallProjectionBatch, RecallProjectionStore, RecallSearchHit, RuntimeTimerKind,
    RuntimeTimerRecord, RuntimeTimerStatus, SessionAttentionUpdate, SessionProjectionMutation,
    SessionProjectionStore, StorageMaintenanceReport, StorageMaintenanceStore, TimerStore,
    TransientStorageRetention, WorkAssignmentCreateResult, WorkAssignmentMutation,
    WorkAssignmentMutationResult, WorkAssignmentRecord, WorkAssignmentStatus, WorkAssignmentStore,
};
pub(in crate::memory::postgres) use crate::memory::{
    ObjectiveActivationAdmission, ObjectiveApprovalWait,
};
pub(in crate::memory::postgres) use crate::observability::Observability;
pub(in crate::memory::postgres) use crate::scheduler::{
    objective_wait_dependency_key, stable_scheduler_dependency_id, SchedulerDependencyKind,
    SchedulerDependencyOwnerKind,
};
pub(in crate::memory::postgres) use chrono::{DateTime, Utc};
pub(in crate::memory::postgres) use serde_json::Value as JsonValue;
pub(in crate::memory::postgres) use sqlx::pool::PoolConnection;
pub(in crate::memory::postgres) use sqlx::postgres::{
    PgConnectOptions, PgConnection, PgListener, PgPoolOptions, PgRow,
};
pub(in crate::memory::postgres) use sqlx::{
    ConnectOptions, Connection, PgPool, Postgres, QueryBuilder, Row,
};
pub(in crate::memory::postgres) use std::future::Future;
pub(in crate::memory::postgres) use std::sync::Arc;
pub(in crate::memory::postgres) use tokio::sync::Notify;
pub(crate) type StoreError = Box<dyn std::error::Error + Send + Sync>;
super::lanes::lane_migration!(sqlx::Postgres, false);
super::lanes::lane_projection!(sqlx::Postgres);
super::lanes::lane_reads!(sqlx::Postgres);

// Stable database-scoped lock for schema installation. It is held on a
// dedicated connection so a Store configured with a one-connection pool can
// still migrate without deadlocking itself.
pub(crate) const SCHEMA_MIGRATION_LOCK: i64 = 0x4D4F_5250_485A_0001_i64;
pub(in crate::memory::postgres) const THREAD_SIGNAL_NOTIFY_CHANNEL: &str =
    "morphz_thread_signal_change";
pub(in crate::memory::postgres) const EDGE_COMMAND_NOTIFY_CHANNEL: &str =
    "morphz_edge_command_change";
pub(in crate::memory::postgres) const EVENT_NOTIFY_CHANNEL: &str = "morphz_durable_event_change";

mod action_group;
mod activation;
mod activation_approval_wait;
mod agent_provider;
mod approval;
mod batch2_migration;
mod custom;
mod delegation;
mod delivery;
mod edge;
mod event_and_recall;
mod execution;
mod harness_retention;
mod objective;
mod objective_approval_wait;
mod plan_execution;
mod provider_state;
mod runtime_snapshot;
mod schedule;
mod scheduler;
mod session;
mod session_timeline;
mod target;
mod terminal;
mod thread;
mod thread_group;
mod timer_and_context;
mod tx_helpers;

pub(crate) async fn append_cognitive_event(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    event: &Event,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if !append_event_in_tx(tx, event).await? {
        return Err("duplicate cognitive record".into());
    }
    Ok(())
}

pub(crate) async fn install_fork_work(
    _db: &sqlx::Pool<sqlx::Postgres>,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    work: &crate::orchestrator::context::cognitive_version::ordinary::Work,
    now: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let g = &work.genesis;
    let root = crate::orchestrator::context::cognitive_version::pg::create_branch(tx, work).await?;
    for e in std::iter::once(&g.seed).chain(&g.events) {
        append_cognitive_event(tx, e).await?;
    }
    for doc in &g.recall {
        enqueue_recall_document_in_tx(tx, doc).await?;
    }
    insert_snapshot_in_tx(
        tx,
        &g.receipt.context_id,
        0,
        &root,
        &g.receipt.projected_hash,
        &g.seed.id,
        now,
    )
    .await?;
    let thread = thread::ensure_thread_in_tx(tx, &work.thread).await?;
    append_cognitive_event(tx, &work.input).await?;
    if !append_direct_thread_signal_in_tx(tx, &work.input, &thread.id).await? {
        return Err("missing fork scheduling signal".into());
    }
    Ok(())
}
pub(crate) async fn install_rewind(
    db: &PgPool,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    g: &crate::orchestrator::context::cognitive_version::rewind::Genesis,
    now: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let context = &g.receipt.context_id;
    let adapter=crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::from_pool_uninitialized(db.clone());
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
        if !append_event_in_tx(tx, e).await? {
            return Err("duplicate rewind event".into());
        }
    }
    for doc in &g.recall {
        enqueue_recall_document_in_tx(tx, doc).await?;
    }
    insert_snapshot_in_tx(
        tx,
        context,
        0,
        &serde_json::to_value(&g.state)?,
        &g.receipt.projected_hash,
        &g.seed.id,
        now,
    )
    .await
}
mod user_input;
mod work_and_maintenance;

#[cfg(test)]
pub(crate) use self::batch2_migration::postgres_batch2_equivalence_page_sql;
pub(crate) use self::batch2_migration::{
    lock_postgres_batch2_tables, postgres_index_exists, postgres_table_exists, quote_pg_ident,
    validate_postgres_batch2_legacy_equivalence,
};
pub(crate) use self::tx_helpers::now_text;

pub(in crate::memory::postgres) use self::batch2_migration::{
    ensure_schema_migrations_pool, migrate_postgres_retire_legacy_and_rename_contextdb,
    migrate_supported_capabilities_pool, preflight_validate_postgres_batch2,
    run_versioned_migration_pool,
};
#[cfg(test)]
pub(in crate::memory::postgres) use self::event_and_recall::postgres_thread_source_query;
pub(in crate::memory::postgres) use self::objective::{
    insert_new_objective_in_tx, validate_new_objective, OBJECTIVE_SELECT,
};
#[cfg(test)]
pub(in crate::memory::postgres) use self::session_timeline::session_timeline_page_statement;
pub(in crate::memory::postgres) use self::tx_helpers::{
    append_direct_thread_signal_in_tx, append_event_in_tx, append_event_with_sequence_in_tx,
    enqueue_recall_document_in_tx, insert_snapshot_in_tx, mutate_session_projection_in_tx,
    objective_from_row, parse_time, project_observation_in_tx, project_session_timeline_in_tx,
    requires_snapshot, stored_event_in_tx, timer_from_row, upsert_recall_document_in_tx,
    validate_stated_objective,
};

pub struct PostgresStore {
    pub(crate) version_workspace: crate::orchestrator::context::cognitive_version::Workspace,
    pub(in crate::memory::postgres) pool: PgPool,
    pub(in crate::memory::postgres) observability: Arc<Observability>,
    pub(in crate::memory::postgres) edge_command_notify: Arc<Notify>,
    pub(in crate::memory::postgres) browser_edge_jobs: Arc<tokio::sync::broadcast::Sender<String>>,
    pub(in crate::memory::postgres) thread_signal_notify: Arc<Notify>,
    pub(in crate::memory::postgres) event_change_notify: Arc<tokio::sync::watch::Sender<u64>>,
    pub(in crate::memory::postgres) context_db:
        crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter,
}

impl PostgresStore {
    pub async fn new(database_url: &str, max_connections: u32) -> Result<Self, StoreError> {
        Self::new_with_observability(
            database_url,
            max_connections,
            Arc::new(Observability::default()),
        )
        .await
    }

    pub async fn new_with_observability(
        database_url: &str,
        max_connections: u32,
        observability: Arc<Observability>,
    ) -> Result<Self, StoreError> {
        Self::connect_for_runtime(database_url, max_connections, observability, false).await
    }

    /// A storage cutover requires a fence-aware writer and installs the
    /// current fence in the same transaction as the schema changes.
    pub async fn new_for_runtime(
        database_url: &str,
        max_connections: u32,
        observability: Arc<Observability>,
        session_io: bool,
    ) -> Result<Self, StoreError> {
        Self::connect_for_runtime(database_url, max_connections, observability, session_io).await
    }

    async fn connect_for_runtime(
        database_url: &str,
        max_connections: u32,
        observability: Arc<Observability>,
        session_io: bool,
    ) -> Result<Self, StoreError> {
        let options = database_url
            .parse::<PgConnectOptions>()?
            // As with SQLite, query events are dormant unless an explicit
            // `sqlx::query=trace` subscriber is installed. Tests and service
            // diagnostics can therefore count physical round trips without
            // changing Store semantics.
            .log_statements(log::LevelFilter::Trace);
        let migration_connect_started = std::time::Instant::now();
        let migration_lock = PgConnection::connect_with(&options).await;
        observability.record_storage_connection(
            "postgres",
            "migration_lock",
            migration_connect_started.elapsed(),
            if migration_lock.is_ok() {
                "ok"
            } else {
                "error"
            },
        );
        let mut migration_lock = migration_lock?;
        crate::session_io::fence::postgres_writer(&mut migration_lock, session_io).await?;
        sqlx::query("SELECT pg_advisory_lock($1)")
            .bind(SCHEMA_MIGRATION_LOCK)
            .execute(&mut migration_lock)
            .await?;
        crate::session_io::fence::postgres_check(&mut migration_lock, session_io).await?;
        let pool_connect_started = std::time::Instant::now();
        let pool = PgPoolOptions::new()
            .after_connect(move |connection, _| {
                Box::pin(crate::session_io::fence::postgres_writer(
                    connection, session_io,
                ))
            })
            .max_connections(max_connections.max(1))
            // Keep pool admission observable without producing normal service
            // noise: an explicit TRACE subscriber can measure every acquire,
            // while slow waits remain visible at WARN in production logs.
            .acquire_time_level(log::LevelFilter::Trace)
            .acquire_slow_level(log::LevelFilter::Warn)
            .acquire_slow_threshold(std::time::Duration::from_millis(100))
            .connect_with(options)
            .await;
        observability.record_storage_connection(
            "postgres",
            "pool_startup",
            pool_connect_started.elapsed(),
            if pool.is_ok() { "ok" } else { "error" },
        );
        let pool = pool?;
        let migrations = async {
            let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
                .fetch_one(&pool)
                .await?;
            let has_guard = postgres_table_exists(&pool, &schema, "morphz_session_io_guard").await?;
            let upgraded_pre_batch2 = if has_guard {
                migrate_postgres_retire_legacy_and_rename_contextdb(&pool, session_io).await?
            } else {
                preflight_validate_postgres_batch2(&pool, &schema, session_io).await?;
                false
            };
            ensure_schema_migrations_pool(&pool).await?;
            run_versioned_migration_pool(
                &pool,
                "20260718_01_supported_capabilities",
                migrate_supported_capabilities_pool(&pool),
            )
            .await?;
            let store = Self {
                pool: pool.clone(),
                version_workspace: Default::default(),
                observability: Arc::clone(&observability),
                edge_command_notify: Arc::new(Notify::new()),
                browser_edge_jobs: Arc::new(tokio::sync::broadcast::channel(128).0),
                thread_signal_notify: Arc::new(Notify::new()),
                event_change_notify: Arc::new(tokio::sync::watch::channel(0).0),
                context_db: crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::from_pool_uninitialized(pool.clone()),
            };
            // Session Sandbox persistence shipped after the original
            // directory migration had already been recorded by production
            // databases. Keep the upgrade in its own immutable migration:
            // editing migrate_supported_capabilities() only helps fresh
            // databases and leaves existing deployments without the column.
            store
                .run_versioned_migration(
                    "20260830_01_session_sandbox_mode",
                    store.migrate_session_sandbox_mode(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260901_01_session_permission_mode",
                    store.migrate_session_permission_mode(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260902_01_session_default_target",
                    store.migrate_session_default_target(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260826_01_work_assignments",
                    store.migrate_work_assignments(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260826_02_work_assignment_leases",
                    store.migrate_work_assignment_leases(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260815_03_session_projection_sequences",
                    store.migrate_session_projection_sequences(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260720_01_recall_projection",
                    store.migrate_recall_projection(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260723_01_recall_outbox_attention_projection",
                    store.migrate_recall_outbox_attention_projection(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260720_02_cognitive_clock",
                    store.migrate_cognitive_clock(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260718_02_execution_jobs",
                    execution::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260721_01_execution_targets",
                    target::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260721_04_execution_target_authorizations",
                    target::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration("20260721_02_edge_execution", edge::migrate(&store.pool))
                .await?;
            store
                .run_versioned_migration(
                    "20260816_02_edge_command_notifications",
                    edge::migrate_edge_command_notifications(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261211_01_browser_edge_queue_notifications",
                    edge::migrate_browser_edge_notifications(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260721_03_edge_device_identity",
                    edge::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260719_02_action_groups",
                    action_group::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration("20260718_03_approvals", approval::migrate(&store.pool))
                .await?;
            store
                .run_versioned_migration("20260718_04_threads", thread::migrate(&store.pool))
                .await?;
            store
                .run_versioned_migration(
                    "20261002_01_thread_response_annotations",
                    thread::migrate_response_annotations(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261022_01_thread_evaluation_policy_control",
                    thread::migrate_evaluation_policy_control(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260730_01_thread_groups",
                    thread_group::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260803_01_attached_parent_thread_supervision",
                    thread_group::migrate_attached_supervision_to_parent_threads(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260718_05_activations",
                    activation::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260726_01_plan_executions",
                    plan_execution::migrate(&store.pool),
                )
                .await?;
            // The checkpoint view references Plans and is used by admission
            // functions below. Both dependencies must exist on a fresh store.
            for version in [
                "20260908_01_activation_approval_waits",
                "20260908_03_retain_approval_resume_boundary",
                "20260908_04_nested_plan_approval_waits",
                "20260908_05_infer_parent_approval_waits",
                "20260908_06_objective_approval_waits",
            ] {
                store
                    .run_versioned_migration(
                        version,
                        activation_approval_wait::migrate(&store.pool),
                    )
                    .await?;
            }
            store
                .run_versioned_migration(
                    "20260816_01_thread_signal_notifications",
                    activation::migrate_thread_signal_notifications(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260831_03_scheduler_latency_fast_path_pending_signal",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            // The original fast-path migration used an unqualified
            // `DROP FUNCTION`, so initializing another schema could remove a
            // peer Runtime's function after the original migration was
            // already recorded. A new migration identity both installs the
            // schema-qualified definitions and repairs affected databases.
            store
                .run_versioned_migration(
                    "20260901_01_scheduler_latency_fast_path_schema_isolation",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            // Existing databases must replace the server-side admission
            // function too; editing the earlier migration only fixes new ones.
            store
                .run_versioned_migration(
                    "20260911_01_scheduler_dependency_ready_fifo",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260908_02_activation_approval_wait_admission",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260909_01_terminal_activation_owners",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration("20260718_06_schedules", schedule::migrate(&store.pool))
                .await?;
            // Replace the existing PL/pgSQL admission function, not only its
            // source used when bootstrapping a new database.
            store
                .run_versioned_migration(
                    "20261002_02_annotation_protocol_batch_isolation",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            // Completed context maintenance still owns an unreleased dialogue
            // lane while its exact receipt waits for successor materialization.
            // Upgrade the stored admission function on existing databases too.
            store
                .run_versioned_migration(
                    "20261022_01_dialogue_maintenance_handoff_lane",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261207_01_retire_signal_outbox_from_fast_paths",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            // Refresh the server-side CAS on existing stores as well. A newer
            // revision alone cannot reopen terminal work or steal a live lease.
            store
                .run_versioned_migration(
                    "20261212_01_activation_terminal_and_live_lease_fences",
                    activation::migrate_latency_fast_paths(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260731_01_scheduler_dependencies",
                    scheduler::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260731_02_objective_wait_dependencies",
                    scheduler::backfill_objective_wait_dependencies(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration("20260718_07_delivery", delivery::migrate(&store.pool))
                .await?;
            store
                .run_versioned_migration(
                    "20260718_08_delegations",
                    delegation::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260720_03_principal_identity",
                    store.migrate_principal_identity(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260820_02_principal_context_encounters",
                    store.migrate_principal_context_encounters(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260724_01_event_causal_projection",
                    store.migrate_event_causal_projection(),
                )
                .await?;
            store.run_versioned_migration("20261218_01_session_cache_seed", async {
                sqlx::query("CREATE INDEX IF NOT EXISTS idx_pg_events_session_cache_seed
                    ON events(session_id, (payload#>>'{prompt_cache_transport_seed,session_contract_digest}'), sequence DESC)
                    WHERE topic='chat/assistant_call' AND type='agent_call'
                      AND payload#>>'{prompt_cache_transport_seed,session_contract_digest}' IS NOT NULL")
                    .execute(&store.pool).await?;
                Ok(())
            }).await?;
            store
                .run_versioned_migration(
                    "20261016_01_evaluation_results_timeline",
                    store.migrate_session_timeline(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261102_01_session_timeline_text_pages",
                    store.migrate_session_timeline_text_pages(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261205_01_session_lanes",
                    migrate_session_lanes(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    super::lanes::SESSION_LANE_PAYLOAD_MIGRATION,
                    super::lanes::migrate_session_lane_payloads_postgres(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260730_01_context_token_budget",
                    store.migrate_context_token_budget(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260801_01_provider_accounts",
                    store.migrate_provider_accounts(),
                )
                .await?;
            store.run_versioned_migration("20261213_01_provider_media", async {
                sqlx::query("ALTER TABLE provider_model_catalog ADD COLUMN IF NOT EXISTS input_modalities_json TEXT, ADD COLUMN IF NOT EXISTS media_endpoint_hash TEXT").execute(&store.pool).await?;
                Ok(())
            }).await?;
            store
                .run_versioned_migration(
                    "20260901_01_agent_provider_bindings",
                    agent_provider::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration("20261002_01_agent_rom", custom::migrate(&store.pool))
                .await?;
            store
                .run_versioned_migration(
                    "20261016_01_terminal_sessions",
                    terminal::migrate(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261016_02_terminal_commands",
                    terminal::migrate_commands(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261016_03_terminal_human_origin",
                    terminal::migrate_human(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261004_01_agent_provider_policy_modes",
                    agent_provider::migrate_policy_modes(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261002_02_agent_rom_authoring_state",
                    custom::migrate_authoring_state(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION,
                    custom::migrate_table_names(&store.pool),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260725_01_recall_segmented_index",
                    store.resegment_recall_documents(),
                )
                .await?;
            if sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = '20260815_01_recall_whole_document_index'",
            )
            .fetch_one(&store.pool)
            .await?
                == 0
            {
                store.migrate_recall_whole_document_schema_and_chunks().await?;
            }
            store
                .run_versioned_migration(
                    "20260815_02_recall_whole_document_event_backfill",
                    store.enqueue_recall_whole_document_event_backfill(),
                )
                .await?;
            // These indexes were introduced after the component migrations
            // above had already shipped. Keep them in a new migration so an
            // existing PostgreSQL deployment receives the same hot-path
            // indexes as a newly-created database.
            store
                .run_versioned_migration(
                    "20260815_04_sql_performance_indexes",
                    store.migrate_sql_performance_indexes(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260816_03_directory_domain_constraints",
                    store.migrate_directory_domain_constraints(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260816_04_core_domain_constraints",
                    store.migrate_core_domain_constraints(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260816_05_bounded_read_model",
                    store.migrate_bounded_read_model(),
                )
                .await?;
            store
                .run_versioned_migration("20260925_01_task_model_selection", async {
                    for table in ["threads", "objectives", "schedules"] {
                        for column in ["model_alias", "reasoning_effort"] {
                            sqlx::query(&format!(
                                "ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {column} TEXT"
                            ))
                            .execute(&store.pool)
                            .await?;
                        }
                    }
                    Ok(())
                })
                .await?;
            store
                .run_versioned_migration(
                    "20261101_01_navigation_directory_index",
                    crate::memory::directory::index::postgres(&store.pool),
                )
                .await?;
            store.run_versioned_migration("20261116_01_product_pages", crate::memory::product_page::postgres(&store.pool)).await?;
            store.run_versioned_migration(
                "20261101_03_session_priority_index",
                crate::memory::directory::priority::postgres(&store.pool),
            ).await?;
            store.run_versioned_migration("20261101_04_schedule_directory_index",crate::memory::directory::schedule_index::postgres(&store.pool)).await?;
            store.run_versioned_migration("20261101_05_approval_directory_index",crate::memory::directory::approval_index::postgres(&store.pool)).await?;
            store.run_versioned_migration("20261101_06_binding_agent_index",crate::memory::directory::binding_agent::postgres(&store.pool)).await?;
            store.run_versioned_migration("20261101_07_terminal_catalog_index", terminal::migrate_catalog(&store.pool)).await?;
            store.run_versioned_migration("20261101_08_scheduler_recovery_index", crate::memory::recovery::postgres_scheduler_indexes(&store.pool)).await?;
            store.run_versioned_migration("20261218_01_terminal_session_page", async {
                sqlx::query(crate::memory::directory::index::TERMINAL_SESSION_PAGE)
                    .execute(&store.pool).await?;
                Ok(())
            }).await?;
            store.run_versioned_migration("20261101_09_activity_page_index", async {
                sqlx::query(crate::memory::activity_page::LIVE_GOAL_INDEX).execute(&store.pool).await?;
                for sql in crate::memory::audit_page::INDEXES {sqlx::query(sql).execute(&store.pool).await?;}
                sqlx::query(crate::memory::wait_head::INDEX).execute(&store.pool).await?;
                for sql in crate::memory::job_header::HEADER_INDEXES {sqlx::query(sql).execute(&store.pool).await?;}
                Ok(())
            }).await?;
            // Index creation is retried outside the versioned migration so a
            // deployment that failed to build it once recovers on a later
            // start without editing migration history.
            store.ensure_recall_search_acceleration().await?;
            store.run_versioned_migration("20261101_02_event_change_notifications", async {
                sqlx::query("CREATE OR REPLACE FUNCTION morphz_notify_durable_event_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_notify('morphz_durable_event_change', TG_TABLE_SCHEMA); RETURN NEW; END $$").execute(&store.pool).await?;
                sqlx::query("DO $morphz_trigger$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='events'::regclass AND tgname='morphz_durable_event_change') THEN CREATE TRIGGER morphz_durable_event_change AFTER INSERT ON events FOR EACH ROW EXECUTE FUNCTION morphz_notify_durable_event_change(); END IF; END $morphz_trigger$").execute(&store.pool).await?;
                Ok(())
            }).await?;
            if !has_guard {
                let _ = migrate_postgres_retire_legacy_and_rename_contextdb(&pool, session_io).await?;
            } else {
                let _ = upgraded_pre_batch2;
            }
            let context_db =
                crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::attach(
                    pool.clone(),
                )
                .await?;
            let store = Self {
                context_db,
                ..store
            };
            store
                .run_versioned_migration(
                    "20260719_01_session_projections",
                    store.migrate_session_projections(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260815_01_recall_whole_document_index",
                    store.migrate_recall_whole_document_index(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260820_01_tool_call_history",
                    store.migrate_tool_call_history(),
                )
                .await?;
            store.run_versioned_migration(
                "20261224_01_readable_assistant_calls",
                store.reindex_readable_assistant_calls(),
            ).await?;
            store
                .run_versioned_migration(
                    "20261018_01_terminal_delivery_observations",
                    store.migrate_terminal_delivery_observations(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261220_01_principal_policies_and_leases",
                    async {
                        let mut tx = store.pool.begin().await?;
                        let add_policies =
                            !postgres_table_exists(&mut *tx, &schema, "principal_policies").await?;
                        sqlx::query(
                            r#"CREATE TABLE IF NOT EXISTS principal_policies (
                                agent_id TEXT NOT NULL,
                                principal_id TEXT NOT NULL,
                                permission_mode TEXT CHECK(permission_mode IN ('request_approval', 'auto_review', 'full_access')),
                                sandbox_mode TEXT CHECK(sandbox_mode IN ('workspace-write', 'danger-full-access')),
                                revision BIGINT NOT NULL DEFAULT 1 CHECK(revision >= 1),
                                created_at TEXT NOT NULL,
                                updated_at TEXT NOT NULL,
                                PRIMARY KEY (agent_id, principal_id),
                                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
                                FOREIGN KEY (principal_id) REFERENCES principals(id) ON DELETE CASCADE
                            )"#,
                        )
                        .execute(&mut *tx)
                        .await?;
                        sqlx::query(
                            r#"CREATE INDEX IF NOT EXISTS idx_pg_principal_policies_principal
                               ON principal_policies(principal_id, agent_id)"#,
                        )
                        .execute(&mut *tx)
                        .await?;
                        sqlx::query(
                            "ALTER TABLE capability_leases DROP CONSTRAINT IF EXISTS capability_leases_scope_check",
                        )
                        .execute(&mut *tx)
                        .await?;
                        sqlx::query(
                            "ALTER TABLE capability_leases ADD CONSTRAINT capability_leases_scope_check CHECK (scope IN ('thread', 'objective', 'session', 'principal'))",
                        )
                        .execute(&mut *tx)
                        .await?;
                        if add_policies {
                            crate::session_io::fence::reconcile_postgres_migration(
                                &mut tx,
                                session_io,
                                &[],
                                &[],
                                &["principal_policies"],
                            )
                            .await
                            .map_err(|error| -> StoreError { error.to_string().into() })?;
                        }
                        tx.commit().await?;
                        Ok::<(), StoreError>(())
                    },
                )
                .await?;
            Ok::<Self, StoreError>(store)
        }
        .await;
        let unlock = sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(SCHEMA_MIGRATION_LOCK)
            .execute(&mut migration_lock)
            .await;
        let store = migrations?;
        unlock?;
        store.run_versioned_migration("20261101_10_commit_visible_event_tail",async {
            sqlx::query("ALTER TABLE events ADD COLUMN IF NOT EXISTS append_xid xid8 NOT NULL DEFAULT '0'::xid8").execute(&store.pool).await?;
            sqlx::query("CREATE INDEX IF NOT EXISTS idx_event_append_xid_sequence ON events(append_xid,sequence)").execute(&store.pool).await?;
            // Assign the transaction identity before reserving a sequence even
            // for direct native SQL writers. No global writer serialization.
            sqlx::query("DO $migration$ DECLARE source TEXT := pg_get_serial_sequence('events','sequence'); BEGIN EXECUTE format('CREATE OR REPLACE FUNCTION morphz_next_event_sequence() RETURNS BIGINT LANGUAGE plpgsql AS $function$ BEGIN PERFORM pg_current_xact_id(); RETURN nextval(%L::regclass); END $function$',source); END $migration$").execute(&store.pool).await?;
            sqlx::query("ALTER TABLE events ALTER COLUMN sequence SET DEFAULT morphz_next_event_sequence()").execute(&store.pool).await?;
            sqlx::query("CREATE OR REPLACE FUNCTION morphz_event_append_xid() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.append_xid := pg_current_xact_id(); RETURN NEW; END $$").execute(&store.pool).await?;
            sqlx::query("DROP TRIGGER IF EXISTS morphz_event_append_xid ON events").execute(&store.pool).await?;
            sqlx::query("CREATE TRIGGER morphz_event_append_xid BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION morphz_event_append_xid()").execute(&store.pool).await?;
            Ok(())
        }).await?;
        store
            .run_versioned_migration(
                "20261101_11_approval_thread_page",
                crate::memory::directory::approval_index::postgres(&store.pool),
            )
            .await?;
        store
            .run_versioned_migration("20261101_12_delegation_page", async {
                for sql in crate::memory::delegation_page::INDEXES {
                    sqlx::query(sql).execute(&store.pool).await?;
                }
                Ok(())
            })
            .await?;
        store.start_database_change_listener(database_url).await?;
        Ok(store)
    }

    pub(super) async fn acquire_observed(
        &self,
        operation: &'static str,
    ) -> Result<PoolConnection<Postgres>, StoreError> {
        let started = std::time::Instant::now();
        let connection = self.pool.acquire().await;
        self.observability.record_storage_pool_acquire(
            "postgres",
            operation,
            started.elapsed(),
            if connection.is_ok() { "ok" } else { "error" },
        );
        connection.map_err(Into::into)
    }

    async fn start_database_change_listener(&self, database_url: &str) -> Result<(), StoreError> {
        let schema = sqlx::query_scalar::<_, String>("SELECT current_schema()")
            .fetch_one(&self.pool)
            .await?;
        let mut listener = PgListener::connect(database_url).await?;
        listener.listen(THREAD_SIGNAL_NOTIFY_CHANNEL).await?;
        listener.listen(EDGE_COMMAND_NOTIFY_CHANNEL).await?;
        listener.listen("morphz_browser_edge_queue").await?;
        listener.listen(EVENT_NOTIFY_CHANNEL).await?;
        sqlx::query("SELECT set_config('application_name',$1,false)")
            .bind(format!("morphz-store-{schema}"))
            .execute(&mut listener)
            .await?;
        let event_change_notify = Arc::downgrade(&self.event_change_notify);
        let thread_signal_notify = Arc::downgrade(&self.thread_signal_notify);
        let edge_command_notify = Arc::downgrade(&self.edge_command_notify);
        let browser_edge_jobs = Arc::downgrade(&self.browser_edge_jobs);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    notification = listener.try_recv() => match notification {
                        Ok(Some(notification)) => {
                            // PostgreSQL channels are database-scoped. The
                            // payload keeps independent Morphz schemas from
                            // waking and querying each other's queues.
                            if notification.channel() == "morphz_browser_edge_queue" {
                                if let (Ok((source_schema, node)), Some(jobs)) = (
                                    serde_json::from_str::<(String, String)>(notification.payload()),
                                    browser_edge_jobs.upgrade(),
                                ) {
                                    if source_schema == schema {
                                        let _ = jobs.send(node);
                                    }
                                }
                                continue;
                            }
                            if notification.payload() != schema {
                                continue;
                            }
                            if notification.channel() == EVENT_NOTIFY_CHANNEL {
                                if let Some(notify) = event_change_notify.upgrade() {
                                    super::event_changes::wake(&notify);
                                }
                            }
                            let notify = match notification.channel() {
                                THREAD_SIGNAL_NOTIFY_CHANNEL => thread_signal_notify.upgrade(),
                                EDGE_COMMAND_NOTIFY_CHANNEL => edge_command_notify.upgrade(),
                                _ => None,
                            };
                            if let Some(notify) = notify {
                                // `notify_one` retains a permit if a consumer
                                // is between waits, closing commit-before-wait
                                // races without making NOTIFY authoritative.
                                notify.notify_one();
                            } else if thread_signal_notify.upgrade().is_none()
                                && edge_command_notify.upgrade().is_none()
                            {
                                break;
                            }
                        }
                        Ok(None) => {
                            // try_recv exposes the reconnect gap; recv hides it.
                            // LISTEN is active again before the recovery hint.
                            if let Some(notify) = event_change_notify.upgrade() { super::event_changes::wake(&notify); }
                            if let Some(notify) = thread_signal_notify.upgrade() { notify.notify_one(); }
                            if let Some(notify) = edge_command_notify.upgrade() { notify.notify_one(); }
                            if let Some(jobs) = browser_edge_jobs.upgrade() { let _ = jobs.send("*".into()); }
                        }
                        Err(error) => {
                            if let Some(notify) = event_change_notify.upgrade() { super::event_changes::wake(&notify); }
                            tracing::warn!(
                                %error,
                                event_code = "memory.postgres.scheduler_listener.receive_failed",
                                "PostgreSQL scheduler notification listener failed; bounded durable recovery remains active"
                            );
                            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                        }
                    },
                    _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {
                        if thread_signal_notify.upgrade().is_none()
                            && edge_command_notify.upgrade().is_none()
                        {
                            break;
                        }
                    }
                }
            }
        });
        Ok(())
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    async fn run_versioned_migration<F>(
        &self,
        version: &str,
        migration: F,
    ) -> Result<(), StoreError>
    where
        F: Future<Output = Result<(), StoreError>>,
    {
        run_versioned_migration_pool(&self.pool, version, migration).await
    }

    async fn migrate_session_sandbox_mode(&self) -> Result<(), StoreError> {
        sqlx::query("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sandbox_mode TEXT")
            .execute(&self.pool)
            .await?;
        add_and_validate_postgres_check(
            &self.pool,
            "sessions",
            "sessions_sandbox_mode_domain",
            "sandbox_mode IN ('workspace-write', 'danger-full-access')",
        )
        .await?;
        Ok(())
    }

    async fn migrate_session_permission_mode(&self) -> Result<(), StoreError> {
        sqlx::query("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS permission_mode TEXT")
            .execute(&self.pool)
            .await?;
        add_and_validate_postgres_check(
            &self.pool,
            "sessions",
            "sessions_permission_mode_domain",
            "permission_mode IN ('request_approval', 'auto_review', 'full_access')",
        )
        .await?;
        Ok(())
    }

    async fn migrate_session_default_target(&self) -> Result<(), StoreError> {
        sqlx::query("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS default_target_id TEXT")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn migrate_bounded_read_model(&self) -> Result<(), StoreError> {
        for statement in [
            r#"ALTER TABLE thread_activations
               ADD COLUMN IF NOT EXISTS admission_rank SMALLINT NOT NULL DEFAULT 3
               CHECK(admission_rank BETWEEN 0 AND 4)"#,
            r#"UPDATE thread_activations AS activation
               SET admission_rank = CASE
                 WHEN event.type = 'user_message' THEN 0
                 WHEN activation.trigger_kind = 'chat/thread_completion_ready' THEN 1
                 WHEN event.objective_id IS NOT NULL
                   OR event.payload ? 'objective_evaluation_id'
                   OR left(event.topic, 10) = 'objective/' THEN 2
                 WHEN event.payload @> '{"runtime_maintenance": true}'::jsonb
                   OR event.topic IN ('runtime/context_maintenance', 'chat/context_maintenance') THEN 4
                 ELSE 3
               END
               FROM events AS event
               WHERE event.id = activation.trigger_event_id"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_thread_activations_admission_queue
               ON thread_activations(admission_rank, created_at, id)
               WHERE status = 'queued'"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_action_groups_running_recovery
               ON action_groups(created_at, id) WHERE status = 'running'"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_delegations_parent_context_updated
               ON delegations(parent_context_id, updated_at DESC, id)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_delegations_child_context_updated
               ON delegations(child_context_id, updated_at DESC, id)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_delegations_status
               ON delegations(status, updated_at, id)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_delegations_active_updated
               ON delegations(updated_at, id)
               WHERE status IN ('queued', 'running')"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_attention_ack_context_sequence
               ON attention_acknowledgements(context_id, event_sequence, key)"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    async fn migrate_provider_accounts(&self) -> Result<(), StoreError> {
        for statement in [
            r#"CREATE TABLE IF NOT EXISTS provider_account_states (
                account_id TEXT PRIMARY KEY,
                revision BIGINT NOT NULL CHECK(revision >= 0),
                status TEXT NOT NULL,
                cooldown_until TEXT,
                last_error_kind TEXT,
                last_used_at TEXT,
                updated_at TEXT NOT NULL
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_provider_account_states_status
                ON provider_account_states(status, cooldown_until, last_used_at)"#,
            r#"CREATE TABLE IF NOT EXISTS provider_route_account_states (
                route_id TEXT NOT NULL,
                account_id TEXT NOT NULL,
                revision BIGINT NOT NULL CHECK(revision >= 0),
                status TEXT NOT NULL,
                cooldown_until TEXT,
                last_error_kind TEXT,
                last_used_at TEXT,
                updated_at TEXT NOT NULL,
                PRIMARY KEY(route_id, account_id)
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_provider_route_account_states_status
                ON provider_route_account_states(route_id, status, cooldown_until, last_used_at)"#,
            r#"UPDATE provider_account_states
                SET status = 'ready',
                    cooldown_until = NULL,
                    last_error_kind = NULL
                WHERE status IN ('rate_limited', 'quota_exhausted', 'cooldown')"#,
            r#"CREATE TABLE IF NOT EXISTS provider_account_affinities (
                route_id TEXT NOT NULL,
                scope_key TEXT NOT NULL,
                account_id TEXT NOT NULL,
                revision BIGINT NOT NULL CHECK(revision >= 0),
                updated_at TEXT NOT NULL,
                PRIMARY KEY(route_id, scope_key)
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_provider_account_affinities_account
                ON provider_account_affinities(account_id, updated_at)"#,
            r#"CREATE TABLE IF NOT EXISTS provider_refresh_leases (
                account_id TEXT PRIMARY KEY,
                generation BIGINT NOT NULL CHECK(generation > 0),
                owner_id TEXT NOT NULL,
                lease_expires_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )"#,
            r#"CREATE TABLE IF NOT EXISTS provider_model_catalog (
                provider_instance_id TEXT NOT NULL,
                auth_account_id TEXT NOT NULL,
                physical_model TEXT NOT NULL,
                adapter_id TEXT NOT NULL,
                adapter_version TEXT NOT NULL,
                protocol TEXT NOT NULL,
                source TEXT NOT NULL,
                observed_at TEXT NOT NULL,
                PRIMARY KEY(provider_instance_id, auth_account_id, physical_model)
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_provider_model_catalog_observed
                ON provider_model_catalog(provider_instance_id, observed_at DESC, physical_model)"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    async fn migrate_work_assignments(&self) -> Result<(), StoreError> {
        for statement in [
            r#"CREATE TABLE IF NOT EXISTS work_assignments (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                external_id TEXT NOT NULL,
                agent_id TEXT NOT NULL REFERENCES agents(id),
                context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                session_id TEXT NOT NULL REFERENCES sessions(id),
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
                revision BIGINT NOT NULL CHECK(revision >= 1),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(kind, external_id, role, context_id)
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_work_assignments_context_status_updated
               ON work_assignments(context_id, status, updated_at DESC, id)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_work_assignments_agent_kind_updated
               ON work_assignments(agent_id, kind, updated_at DESC, id)"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    async fn migrate_work_assignment_leases(&self) -> Result<(), StoreError> {
        for statement in [
            r#"ALTER TABLE work_assignments
               ADD COLUMN IF NOT EXISTS lease_expires_at TEXT"#,
            r#"UPDATE work_assignments
               SET lease_expires_at = updated_at
               WHERE lease_expires_at IS NULL"#,
            r#"ALTER TABLE work_assignments
               ALTER COLUMN lease_expires_at SET NOT NULL"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    async fn migrate_recall_projection(&self) -> Result<(), StoreError> {
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS recall_documents (
                 context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                 document_kind TEXT NOT NULL CHECK(document_kind IN ('event', 'frame')),
                 document_id TEXT NOT NULL,
                 revision BIGINT NOT NULL CHECK(revision >= 0),
                 searchable_text TEXT NOT NULL,
                 search_term_keys TEXT[] NOT NULL DEFAULT '{}',
                 preview TEXT NOT NULL,
                 retired BOOLEAN NOT NULL,
                 updated_sequence BIGINT NOT NULL CHECK(updated_sequence >= 0),
                 state_hash TEXT NOT NULL,
                 PRIMARY KEY(context_id, document_kind, document_id)
               )"#,
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "ALTER TABLE recall_documents ADD COLUMN IF NOT EXISTS search_term_keys TEXT[] NOT NULL DEFAULT '{}'",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_pg_recall_documents_context_updated
               ON recall_documents(context_id, updated_sequence DESC, document_id)"#,
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Removes the temporary physical chunk layer while preserving every
    /// term under bounded row and byte budgets before retiring the chunk table.
    async fn migrate_recall_whole_document_schema_and_chunks(&self) -> Result<(), StoreError> {
        const PAGE: i64 = 250;
        const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
        let mut tx = self.pool.begin().await?;
        let chunks_exist = sqlx::query_scalar::<_, bool>(
            "SELECT to_regclass('recall_document_chunks') IS NOT NULL",
        )
        .fetch_one(&mut *tx)
        .await?;
        let mut cursor: Option<(String, String, String)> = None;
        loop {
            let size_rows: Vec<(String, String, String, i64)> = match &cursor {
                Some((context_id, document_kind, document_id)) => {
                    sqlx::query_as(
                        r#"SELECT d.context_id, d.document_kind, d.document_id,
                                  COALESCE(octet_length(d.searchable_text), 0)::BIGINT
                           FROM recall_documents d
                           WHERE (d.context_id, d.document_kind, d.document_id) > ($1, $2, $3)
                           ORDER BY d.context_id, d.document_kind, d.document_id
                           LIMIT $4"#,
                    )
                    .bind(context_id)
                    .bind(document_kind)
                    .bind(document_id)
                    .bind(PAGE)
                    .fetch_all(&mut *tx)
                    .await?
                }
                None => {
                    sqlx::query_as(
                        r#"SELECT d.context_id, d.document_kind, d.document_id,
                                  COALESCE(octet_length(d.searchable_text), 0)::BIGINT
                           FROM recall_documents d
                           ORDER BY d.context_id, d.document_kind, d.document_id
                           LIMIT $1"#,
                    )
                    .bind(PAGE)
                    .fetch_all(&mut *tx)
                    .await?
                }
            };
            if size_rows.is_empty() {
                break;
            }
            let mut total_bytes: usize = 0;
            let mut cutoff: Option<(String, String, String)> = None;
            for (ctx, kind, doc_id, row_bytes) in size_rows {
                let entry_bytes = usize::try_from(row_bytes.max(0)).unwrap_or(usize::MAX);
                if entry_bytes > super::recall_migration::DOCUMENT_BYTES {
                    return Err(format!("Recall migration: '{ctx}/{kind}/{doc_id}' exceeds the single-document budget; no text was dropped").into());
                }
                if cutoff.is_some() && total_bytes.saturating_add(entry_bytes) > MAX_PAGE_BYTES {
                    break;
                }
                total_bytes = total_bytes.saturating_add(entry_bytes);
                cutoff = Some((ctx, kind, doc_id));
            }
            let (cut_ctx, cut_kind, cut_id) = cutoff.expect("non-empty size_rows yields cutoff");
            let page = match &cursor {
                Some((context_id, document_kind, document_id)) => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       WHERE (context_id, document_kind, document_id) > ($1, $2, $3)
                         AND (context_id, document_kind, document_id) <= ($4, $5, $6)
                       ORDER BY context_id, document_kind, document_id"#,
                )
                .bind(context_id)
                .bind(document_kind)
                .bind(document_id)
                .bind(&cut_ctx)
                .bind(&cut_kind)
                .bind(&cut_id),
                None => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       WHERE (context_id, document_kind, document_id) <= ($1, $2, $3)
                       ORDER BY context_id, document_kind, document_id"#,
                )
                .bind(&cut_ctx)
                .bind(&cut_kind)
                .bind(&cut_id),
            }
            .fetch_all(&mut *tx)
            .await?;
            if page.is_empty() {
                break;
            }
            let last = &page[page.len() - 1];
            for row in &page {
                let context_id = row.get::<String, _>("context_id");
                let document_kind = row.get::<String, _>("document_kind");
                let document_id = row.get::<String, _>("document_id");
                let stored = row.get::<String, _>("searchable_text");
                let searchable_text = if chunks_exist {
                    super::recall_migration::postgres_chunks(
                        &mut tx,
                        &context_id,
                        &document_kind,
                        &document_id,
                    )
                    .await?
                } else {
                    None
                }
                .unwrap_or_else(|| crate::memory::segment_recall_text(&stored));
                let retired = row.get::<bool, _>("retired");
                let search_term_keys =
                    crate::memory::lexical::recall_term_keys(searchable_text.split_whitespace());
                sqlx::query(
                    r#"UPDATE recall_documents
                       SET searchable_text = $1, search_term_keys = $2, state_hash = $3
                       WHERE context_id = $4 AND document_kind = $5 AND document_id = $6"#,
                )
                .bind(&searchable_text)
                .bind(&search_term_keys)
                .bind(crate::memory::recall_state_hash(&searchable_text, retired))
                .bind(&context_id)
                .bind(&document_kind)
                .bind(&document_id)
                .execute(&mut *tx)
                .await?;
            }
            cursor = Some((
                last.get("context_id"),
                last.get("document_kind"),
                last.get("document_id"),
            ));
        }
        sqlx::query("DROP INDEX IF EXISTS idx_pg_recall_chunks_tsv")
            .execute(&mut *tx)
            .await?;
        sqlx::query("DROP TABLE IF EXISTS recall_document_chunks")
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Rebuilds Frame Recall documents from ContextDB using byte-bounded pages
    /// rather than loading an unbounded full Mind AST.
    async fn migrate_recall_whole_document_index(&self) -> Result<(), StoreError> {
        const CONTEXT_PAGE_LIMIT: usize = 128;
        const FRAME_PAGE_LIMIT: usize = 128;
        const RELATION_PAGE_LIMIT: usize = 256;
        const MAX_NODE_BATCH_BYTES: usize = 4 * 1024 * 1024;
        let mut tx = self.pool.begin().await?;
        use super::recall_migration as scratch;
        sqlx::query(scratch::CREATE_INDEX).execute(&mut *tx).await?;
        let mut after_context_id: Option<String> = None;
        loop {
            let context_ids = self
                .context_db
                .load_context_ids_page_in_transaction(
                    &mut tx,
                    after_context_id.as_deref(),
                    CONTEXT_PAGE_LIMIT,
                )
                .await?;
            if context_ids.is_empty() {
                break;
            }
            after_context_id = context_ids.last().cloned();
            for context_id in context_ids {
                sqlx::query(scratch::CLEAR_INDEX).execute(&mut *tx).await?;
                let mut relation_cursor: Option<(i64, String)> = None;
                loop {
                    let page = self
                        .context_db
                        .load_relations_byte_bounded_page_in_transaction(
                            &mut tx,
                            &context_id,
                            relation_cursor
                                .as_ref()
                                .map(|(order, node)| (*order, node.as_str())),
                            RELATION_PAGE_LIMIT,
                            MAX_NODE_BATCH_BYTES,
                        )
                        .await?;
                    if page.is_empty() {
                        break;
                    }
                    for (order, node, relation) in page {
                        scratch::postgres_put(
                            &mut tx,
                            order,
                            &node,
                            &relation.subject,
                            &relation.object,
                        )
                        .await?;
                        relation_cursor = Some((order, node));
                    }
                }
                sqlx::query(
                    "DELETE FROM recall_documents WHERE context_id = $1 AND document_kind = 'frame'",
                )
                .bind(&context_id)
                .execute(&mut *tx)
                .await?;

                let mut frame_cursor: Option<(i64, String)> = None;
                loop {
                    let frame_page = self
                        .context_db
                        .load_frame_nodes_byte_bounded_page_in_transaction(
                            &mut tx,
                            &context_id,
                            frame_cursor
                                .as_ref()
                                .map(|(order_key, node_id)| (*order_key, node_id.as_str())),
                            FRAME_PAGE_LIMIT,
                            MAX_NODE_BATCH_BYTES,
                        )
                        .await?;
                    if frame_page.is_empty() {
                        break;
                    }
                    frame_cursor = frame_page
                        .last()
                        .map(|(order_key, node_id, _)| (*order_key, node_id.clone()));

                    for (_, _, frame) in &frame_page {
                        let retiring = self
                            .context_db
                            .load_retiring_entry_in_transaction(&mut tx, &context_id, &frame.id)
                            .await?;
                        let retired = self
                            .context_db
                            .is_event_retired_in_transaction(&mut tx, &context_id, &frame.id)
                            .await?;
                        let mut text = crate::orchestrator::context::frame_recall_text(
                            frame,
                            retiring.as_ref(),
                        );
                        scratch::postgres_append(&mut tx, &context_id, &frame.id, &mut text)
                            .await?;
                        let document = crate::orchestrator::context::finish_frame_recall_document(
                            &context_id,
                            frame,
                            retired,
                            &text,
                        );
                        upsert_recall_document_in_tx(&mut tx, &document).await?;
                    }
                }
            }
        }
        sqlx::query(scratch::DROP_INDEX).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn enqueue_recall_whole_document_event_backfill(&self) -> Result<(), StoreError> {
        if sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = '20260805_02_recall_chunk_event_backfill'",
        )
        .fetch_one(&self.pool)
        .await?
            > 0
        {
            return Ok(());
        }
        let now = now_text();
        sqlx::query(
            r#"INSERT INTO recall_projection_outbox
               (context_id, document_kind, document_id, generation, document_json,
                status, attempts, available_at, claimed_by, claim_expires_at,
                last_error, created_at, updated_at)
               SELECT e.context_id, 'event', e.id, GREATEST(e.sequence, 1),
                      jsonb_build_object('retired', COALESCE(d.retired, FALSE)),
                      'pending', 0, $1, NULL, NULL, NULL, $1, $1
               FROM events e
               LEFT JOIN recall_documents d
                 ON d.context_id = e.context_id AND d.document_kind = 'event'
                AND d.document_id = e.id
               WHERE e.context_id IS NOT NULL
                 AND e.topic IN (
                   'chat/user_message', 'chat/reply', 'chat/tool_output',
                   'chat/file_change', 'chat/outbound_message',
                   'chat/context_tx_committed', 'runtime/thread_result',
                   'runtime/delegation_result'
                 )
               ON CONFLICT(context_id, document_kind, document_id) DO NOTHING"#,
        )
        .bind(&now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn migrate_recall_outbox_attention_projection(&self) -> Result<(), StoreError> {
        for statement in [
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_context_topic_time
               ON events(context_id, topic, timestamp, sequence)"#,
            r#"CREATE TABLE IF NOT EXISTS recall_projection_outbox (
                 context_id TEXT NOT NULL,
                 document_kind TEXT NOT NULL CHECK(document_kind IN ('event', 'frame')),
                 document_id TEXT NOT NULL,
                 generation BIGINT NOT NULL CHECK(generation > 0),
                 document_json JSONB NOT NULL,
                 status TEXT NOT NULL CHECK(status IN ('pending', 'processing')),
                 attempts BIGINT NOT NULL DEFAULT 0 CHECK(attempts >= 0),
                 available_at TEXT NOT NULL,
                 claimed_by TEXT,
                 claim_expires_at TEXT,
                 last_error TEXT,
                 created_at TEXT NOT NULL,
                 updated_at TEXT NOT NULL,
                 PRIMARY KEY(context_id, document_kind, document_id)
               )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_recall_outbox_ready
               ON recall_projection_outbox(status, available_at, claim_expires_at, updated_at)"#,
            r#"CREATE TABLE IF NOT EXISTS attention_acknowledgements (
                 context_id TEXT NOT NULL,
                 key TEXT NOT NULL,
                 event_id TEXT NOT NULL UNIQUE REFERENCES events(id) ON DELETE CASCADE,
                 event_sequence BIGINT NOT NULL,
                 source_kind TEXT NOT NULL,
                 source_id TEXT NOT NULL,
                 source_revision BIGINT NOT NULL CHECK(source_revision >= 0),
                 acknowledged_by TEXT NOT NULL,
                 rationale TEXT,
                 acknowledged_at TEXT NOT NULL,
                 PRIMARY KEY(context_id, key)
               )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_attention_ack_context_time
               ON attention_acknowledgements(context_id, acknowledged_at DESC, event_sequence DESC)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_attention_ack_context_sequence
               ON attention_acknowledgements(context_id, event_sequence, key)"#,
            r#"INSERT INTO attention_acknowledgements
               (context_id, key, event_id, event_sequence, source_kind, source_id,
                source_revision, acknowledged_by, rationale, acknowledged_at)
               SELECT context_id, payload->>'key', id, sequence,
                      payload->>'source_kind', payload->>'source_id',
                      (payload->>'source_revision')::BIGINT,
                      payload->>'acknowledged_by', payload->>'rationale', timestamp
               FROM events
               WHERE topic = 'runtime/attention_acknowledged'
                 AND context_id IS NOT NULL AND payload->>'key' IS NOT NULL
               ON CONFLICT(context_id, key) DO UPDATE SET
                 event_id = EXCLUDED.event_id,
                 event_sequence = EXCLUDED.event_sequence,
                 source_kind = EXCLUDED.source_kind,
                 source_id = EXCLUDED.source_id,
                 source_revision = EXCLUDED.source_revision,
                 acknowledged_by = EXCLUDED.acknowledged_by,
                 rationale = EXCLUDED.rationale,
                 acknowledged_at = EXCLUDED.acknowledged_at
               WHERE EXCLUDED.event_sequence > attention_acknowledgements.event_sequence"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    async fn migrate_cognitive_clock(&self) -> Result<(), StoreError> {
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS context_cognitive_clocks (
                 context_id TEXT PRIMARY KEY REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                 tick BIGINT NOT NULL CHECK(tick >= 0),
                 last_signal_batch_id TEXT UNIQUE,
                 revision BIGINT NOT NULL CHECK(revision >= 0)
               )"#,
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Add the Principal directory and causal identity columns in a new
    /// versioned migration. Several owning tables predate identity support;
    /// editing their original migrations would not upgrade an existing
    /// PostgreSQL deployment whose migration versions are already recorded.
    async fn migrate_principal_identity(&self) -> Result<(), StoreError> {
        for statement in [
            r#"CREATE TABLE IF NOT EXISTS principals (
                id TEXT PRIMARY KEY,
                provider_id TEXT NOT NULL,
                assurance TEXT NOT NULL,
                display_name TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_principals_id_lower
               ON principals(lower(id) text_pattern_ops)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_principals_display_name_lower
               ON principals(lower(display_name) text_pattern_ops)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_principals_provider_id_lower
               ON principals(lower(provider_id) text_pattern_ops)"#,
            r#"CREATE TABLE IF NOT EXISTS session_principal_bindings (
                 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                 principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
                 bound_at TEXT NOT NULL,
                 unbound_at TEXT,
                 PRIMARY KEY(session_id, principal_id)
               )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_session_principal_bindings_principal
               ON session_principal_bindings(principal_id, unbound_at, session_id)"#,
            r#"ALTER TABLE IF EXISTS threads
               ADD COLUMN IF NOT EXISTS initiating_principal_id TEXT"#,
            r#"ALTER TABLE IF EXISTS thread_activations
               ADD COLUMN IF NOT EXISTS initiating_principal_id TEXT"#,
            r#"ALTER TABLE IF EXISTS thread_signals
               ADD COLUMN IF NOT EXISTS principal_id TEXT"#,
            r#"ALTER TABLE IF EXISTS execution_jobs
               ADD COLUMN IF NOT EXISTS initiating_principal_id TEXT"#,
            r#"ALTER TABLE IF EXISTS objectives
               ADD COLUMN IF NOT EXISTS initiating_principal_id TEXT"#,
            r#"ALTER TABLE IF EXISTS delegations
               ADD COLUMN IF NOT EXISTS initiating_principal_id TEXT"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    async fn migrate_principal_context_encounters(&self) -> Result<(), StoreError> {
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS principal_context_encounters (
                context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
                encounter_id TEXT NOT NULL UNIQUE,
                first_event_id TEXT NOT NULL,
                first_session_id TEXT NOT NULL,
                first_seen_at TEXT NOT NULL,
                PRIMARY KEY(context_id, principal_id)
            )"#,
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            r#"INSERT INTO principal_context_encounters
               (context_id, principal_id, encounter_id, first_event_id, first_session_id, first_seen_at)
               SELECT first_event.context_id,
                      first_event.principal_id,
                      'principal_encounter_' || first_event.id,
                      first_event.id,
                      first_event.session_id,
                      first_event.timestamp
               FROM (
                   SELECT DISTINCT ON (context_id, payload->>'principal_id')
                          context_id, payload->>'principal_id' AS principal_id,
                          id, session_id, timestamp
                   FROM events
                   WHERE topic = 'chat/user_message'
                     AND context_id IS NOT NULL
                     AND session_id IS NOT NULL
                     AND jsonb_typeof(payload->'principal_id') = 'string'
                   ORDER BY context_id, payload->>'principal_id', sequence
               ) first_event
               ON CONFLICT(context_id, principal_id) DO NOTHING"#,
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Project stable causal route identifiers into indexed Event columns.
    /// Payload is still the immutable source of truth; this projection avoids
    /// JSON substring scans when a caller already knows a Thread or
    /// Activation identifier.
    async fn migrate_event_causal_projection(&self) -> Result<(), StoreError> {
        for statement in [
            "ALTER TABLE events ADD COLUMN IF NOT EXISTS thread_id TEXT",
            "ALTER TABLE events ADD COLUMN IF NOT EXISTS activation_id TEXT",
            "ALTER TABLE events ADD COLUMN IF NOT EXISTS root_turn_id TEXT",
            "ALTER TABLE events ADD COLUMN IF NOT EXISTS objective_id TEXT",
            "CREATE INDEX IF NOT EXISTS idx_pg_events_context_session_topic_thread_time \
             ON events(context_id, session_id, topic, thread_id, timestamp, sequence)",
            "CREATE INDEX IF NOT EXISTS idx_pg_events_context_thread_time \
             ON events(context_id, thread_id, timestamp, sequence)",
            "CREATE INDEX IF NOT EXISTS idx_pg_events_context_thread_type_topic_sequence \
             ON events(context_id, thread_id, type, topic, sequence DESC)",
            "CREATE INDEX IF NOT EXISTS idx_pg_events_session_root_sequence \
             ON events(session_id, root_turn_id, sequence DESC)",
            "CREATE INDEX IF NOT EXISTS idx_pg_events_session_root_attempt_sequence \
             ON events(session_id, root_turn_id, (payload->>'attempt_id'), sequence DESC)",
            "CREATE TABLE IF NOT EXISTS event_causal_projection_backfills (\
             context_id TEXT NOT NULL, session_id TEXT NOT NULL, thread_id TEXT NOT NULL, \
             topic TEXT NOT NULL, completed_at TEXT NOT NULL, \
             PRIMARY KEY(context_id, session_id, thread_id, topic))",
            // QueryFilter's `topic/*` syntax is a deterministic prefix, not
            // a substring search. `text_pattern_ops` keeps that narrow
            // `LIKE 'prefix/%'` predicate indexable under every PostgreSQL
            // locale instead of depending on the database default collation.
            "CREATE INDEX IF NOT EXISTS idx_pg_events_context_topic_prefix_time \
             ON events(context_id, topic text_pattern_ops, timestamp, sequence)",
            "CREATE INDEX IF NOT EXISTS idx_pg_events_context_session_topic_prefix_time \
             ON events(context_id, session_id, topic text_pattern_ops, timestamp, sequence)",
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    async fn migrate_session_timeline(&self) -> Result<(), StoreError> {
        for statement in [
            "CREATE TABLE IF NOT EXISTS session_message_timeline (\
             session_id TEXT NOT NULL, entry_id TEXT NOT NULL, \
             source_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, \
             source_sequence BIGINT NOT NULL CHECK(source_sequence > 0), \
             root_turn_id TEXT NOT NULL, attempt_id TEXT, \
             visible_at_micros BIGINT NOT NULL, output_visible_at_micros BIGINT, \
             display_kind TEXT NOT NULL CHECK(display_kind IN ('input', 'reply', 'progress', 'error')), \
             is_final BOOLEAN NOT NULL, metadata_only BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY(session_id, entry_id))",
            "ALTER TABLE session_message_timeline ADD COLUMN IF NOT EXISTS metadata_only BOOLEAN NOT NULL DEFAULT FALSE",
            "CREATE INDEX IF NOT EXISTS idx_pg_session_message_timeline_page \
             ON session_message_timeline(session_id, visible_at_micros DESC, entry_id DESC)",
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        migrate_session_lanes(&self.pool).await?;
        // Only the derived input identity changed. Keep every immutable Event
        // and rebuild its client-visible index key from that source.
        sqlx::query("DELETE FROM session_message_timeline WHERE display_kind = 'input'")
            .execute(&self.pool)
            .await?;
        // Existing immutable Events are the only backfill source. Bound each
        // batch and make every projection write idempotent, so interruption or
        // a second Host never needs to replay model work or duplicate text.
        let high_water =
            sqlx::query_scalar::<_, i64>("SELECT COALESCE(MAX(sequence), 0) FROM events")
                .fetch_one(&self.pool)
                .await?;
        let mut cursor = 0_i64;
        loop {
            let rows = sqlx::query(
                "SELECT sequence, id, timestamp, actor, type, topic, payload \
                 FROM events WHERE sequence > $1 AND sequence <= $2 \
                 ORDER BY sequence LIMIT 500",
            )
            .bind(cursor)
            .bind(high_water)
            .fetch_all(&self.pool)
            .await?;
            if rows.is_empty() {
                break;
            }
            let mut tx = self.pool.begin().await?;
            for row in rows {
                let sequence = row.get::<i64, _>("sequence");
                let payload = row.get::<JsonValue, _>("payload");
                let event = Event {
                    id: row.get("id"),
                    sequence: u64::try_from(sequence).ok(),
                    timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: payload
                        .as_object()
                        .cloned()
                        .ok_or("Event payload must be a JSON object")?,
                };
                project_session_timeline_in_tx(&mut tx, &event, sequence).await?;
                cursor = sequence;
            }
            tx.commit().await?;
        }
        Ok(())
    }

    async fn migrate_session_timeline_text_pages(&self) -> Result<(), StoreError> {
        sqlx::query("ALTER TABLE session_message_timeline ADD COLUMN IF NOT EXISTS metadata_only BOOLEAN NOT NULL DEFAULT FALSE")
            .execute(&self.pool)
            .await?;
        let high_water = sqlx::query(
            "SELECT session_id, entry_id FROM session_message_timeline ORDER BY session_id DESC, entry_id DESC LIMIT 1",
        )
        .fetch_optional(&self.pool)
        .await?;
        let Some(high_water) = high_water else {
            sqlx::query("CREATE INDEX IF NOT EXISTS idx_pg_session_message_timeline_text_page ON session_message_timeline(session_id, visible_at_micros DESC, entry_id DESC) WHERE NOT metadata_only")
            .execute(&self.pool)
            .await?;
            return Ok(());
        };
        let high_session = high_water.get::<String, _>("session_id");
        let high_entry = high_water.get::<String, _>("entry_id");
        let mut cursor: Option<(String, String)> = None;
        loop {
            // Primary-key seeks and derived booleans bound the backfill's
            // materialized rows and bytes even for large historical payloads.
            let statement = "SELECT t.session_id, t.entry_id, t.metadata_only, \
                (e.topic = 'runtime/provider_recovered' AND NOT (\
                  COALESCE(jsonb_typeof(e.payload->'text') = 'string' AND e.payload->>'text' <> '', FALSE) OR \
                  COALESCE(jsonb_typeof(e.payload->'error') = 'string' AND e.payload->>'error' <> '', FALSE) OR \
                  COALESCE(jsonb_typeof(e.payload->'message') = 'string' AND e.payload->>'message' <> '', FALSE))) AS derived_metadata_only \
              FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id ";
            let rows = if let Some((session, entry)) = &cursor {
                sqlx::query(&(statement.to_owned() + "WHERE (t.session_id, t.entry_id) > ($1, $2) AND (t.session_id, t.entry_id) <= ($3, $4) ORDER BY t.session_id, t.entry_id LIMIT 500"))
                    .bind(session).bind(entry).bind(&high_session).bind(&high_entry)
                    .fetch_all(&self.pool).await?
            } else {
                sqlx::query(&(statement.to_owned() + "WHERE (t.session_id, t.entry_id) <= ($1, $2) ORDER BY t.session_id, t.entry_id LIMIT 500"))
                    .bind(&high_session).bind(&high_entry)
                    .fetch_all(&self.pool).await?
            };
            if rows.is_empty() {
                break;
            }
            let mut tx = self.pool.begin().await?;
            for row in rows {
                let session = row.get::<String, _>("session_id");
                let entry = row.get::<String, _>("entry_id");
                let flag = row.get::<bool, _>("derived_metadata_only");
                if flag != row.get::<bool, _>("metadata_only") {
                    sqlx::query("UPDATE session_message_timeline SET metadata_only = $1 WHERE session_id = $2 AND entry_id = $3")
                        .bind(flag).bind(&session).bind(&entry)
                        .execute(&mut *tx).await?;
                }
                cursor = Some((session, entry));
            }
            tx.commit().await?;
        }
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_pg_session_message_timeline_text_page ON session_message_timeline(session_id, visible_at_micros DESC, entry_id DESC) WHERE NOT metadata_only")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn migrate_context_token_budget(&self) -> Result<(), StoreError> {
        for statement in [
            "ALTER TABLE cognitive_contexts ADD COLUMN IF NOT EXISTS requested_hard_token_limit BIGINT",
            "ALTER TABLE cognitive_contexts ADD COLUMN IF NOT EXISTS token_budget_revision BIGINT NOT NULL DEFAULT 0",
            "ALTER TABLE cognitive_contexts DROP CONSTRAINT IF EXISTS cognitive_contexts_requested_hard_token_limit_check",
            "ALTER TABLE cognitive_contexts ADD CONSTRAINT cognitive_contexts_requested_hard_token_limit_check CHECK (requested_hard_token_limit IS NULL OR requested_hard_token_limit > 0)",
            "ALTER TABLE cognitive_contexts DROP CONSTRAINT IF EXISTS cognitive_contexts_token_budget_revision_check",
            "ALTER TABLE cognitive_contexts ADD CONSTRAINT cognitive_contexts_token_budget_revision_check CHECK (token_budget_revision >= 0)",
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    /// Builds the lexical Recall index.
    ///
    /// The Runtime segments text before storage. PostgreSQL indexes the
    /// complete document's fixed-width term keys with its built-in GIN array
    /// operator class: no extension is required, CJK terms remain exact after
    /// candidate verification, and neither document nor term length leaks a
    /// PostgreSQL index limit into the Recall data model.
    async fn ensure_recall_search_acceleration(&self) -> Result<(), StoreError> {
        if let Err(error) = sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_pg_recall_documents_terms
               ON recall_documents USING GIN (search_term_keys)"#,
        )
        .execute(&self.pool)
        .await
        {
            tracing::warn!(
                error = %error,
                event_code = "memory.postgres.recall_index_create_failed",
                "PostgreSQL could not create the Recall full-text index; Recall is limited to exact document-ID queries"
            );
            return Ok(());
        }
        // The substring index this replaces is dead weight once queries match
        // whole segmented terms.
        for index in [
            "idx_pg_recall_documents_trgm",
            "idx_pg_recall_documents_tsv",
            "idx_pg_recall_chunks_tsv",
        ] {
            if let Err(error) = sqlx::query(&format!("DROP INDEX IF EXISTS {index}"))
                .execute(&self.pool)
                .await
            {
                tracing::warn!(event_code = "memory.postgres.legacy_recall_index_drop_failed", %index, error = %error, "PostgreSQL could not remove a legacy Recall index");
            }
        }
        Ok(())
    }

    /// Rewrites stored Recall documents under the current Runtime segmenter.
    ///
    /// Documents are read in bounded pages. Stored text is already NFKC-folded
    /// and lowercased, and both operations are idempotent, so re-deriving from
    /// it yields exactly what the write path would produce.
    async fn resegment_recall_documents(&self) -> Result<(), StoreError> {
        const PAGE: i64 = 500;
        const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
        let mut cursor: Option<(String, String, String)> = None;
        loop {
            let size_rows: Vec<(String, String, String, i64)> = match &cursor {
                Some((context_id, document_kind, document_id)) => sqlx::query_as(
                    r#"SELECT context_id, document_kind, document_id,
                              COALESCE(octet_length(searchable_text), 0)::BIGINT
                       FROM recall_documents
                       WHERE (context_id, document_kind, document_id) > ($1, $2, $3)
                       ORDER BY context_id, document_kind, document_id
                       LIMIT $4"#,
                )
                .bind(context_id)
                .bind(document_kind)
                .bind(document_id)
                .bind(PAGE),
                None => sqlx::query_as(
                    r#"SELECT context_id, document_kind, document_id,
                              COALESCE(octet_length(searchable_text), 0)::BIGINT
                       FROM recall_documents
                       ORDER BY context_id, document_kind, document_id
                       LIMIT $1"#,
                )
                .bind(PAGE),
            }
            .fetch_all(&self.pool)
            .await?;
            if size_rows.is_empty() {
                break;
            }
            let mut total_bytes: usize = 0;
            let mut cutoff: Option<(String, String, String)> = None;
            for (ctx, kind, doc_id, row_bytes) in size_rows {
                let entry_bytes = usize::try_from(row_bytes.max(0)).unwrap_or(usize::MAX);
                if cutoff.is_some() && total_bytes.saturating_add(entry_bytes) > MAX_PAGE_BYTES {
                    break;
                }
                total_bytes = total_bytes.saturating_add(entry_bytes);
                cutoff = Some((ctx, kind, doc_id));
            }
            let (cut_ctx, cut_kind, cut_id) = cutoff.expect("non-empty size_rows yields cutoff");
            let page = match &cursor {
                Some((context_id, document_kind, document_id)) => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       WHERE (context_id, document_kind, document_id) > ($1, $2, $3)
                         AND (context_id, document_kind, document_id) <= ($4, $5, $6)
                       ORDER BY context_id, document_kind, document_id"#,
                )
                .bind(context_id)
                .bind(document_kind)
                .bind(document_id)
                .bind(&cut_ctx)
                .bind(&cut_kind)
                .bind(&cut_id),
                None => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       WHERE (context_id, document_kind, document_id) <= ($1, $2, $3)
                       ORDER BY context_id, document_kind, document_id"#,
                )
                .bind(&cut_ctx)
                .bind(&cut_kind)
                .bind(&cut_id),
            }
            .fetch_all(&self.pool)
            .await?;
            if page.is_empty() {
                break;
            }
            for row in &page {
                let stored = row.get::<String, _>("searchable_text");
                let segmented = crate::memory::segment_recall_text(&stored);
                if segmented == stored {
                    continue;
                }
                let retired = row.get::<bool, _>("retired");
                sqlx::query(
                    r#"UPDATE recall_documents SET searchable_text = $1, state_hash = $2
                       WHERE context_id = $3 AND document_kind = $4 AND document_id = $5"#,
                )
                .bind(&segmented)
                .bind(crate::memory::recall_state_hash(&segmented, retired))
                .bind(row.get::<String, _>("context_id"))
                .bind(row.get::<String, _>("document_kind"))
                .bind(row.get::<String, _>("document_id"))
                .execute(&self.pool)
                .await?;
            }
            let last = &page[page.len() - 1];
            cursor = Some((
                last.get::<String, _>("context_id"),
                last.get::<String, _>("document_kind"),
                last.get::<String, _>("document_id"),
            ));
        }
        Ok(())
    }

    async fn migrate_session_projections(&self) -> Result<(), StoreError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            r#"INSERT INTO session_projections
               (event_id, context_id, session_id, event_sequence)
               SELECT id, context_id, session_id, sequence
               FROM events
               WHERE context_id IS NOT NULL
                 AND (session_id IS NOT NULL
                      OR (topic = 'chat/context_observation'
                          AND payload->>'context_wide' = 'true'))
                 AND type IN ('user_message', 'tool_output', 'agent_call', 'exception', 'file_change')
                 AND topic NOT IN ('chat/assistant_call', 'chat/progress', 'chat/no_reply',
                                   'chat/context_inspect', 'chat/context_tx_committed',
                                   'chat/runtime_error')
                 AND left(topic, 8) <> 'runtime/'
                 AND NOT (
                     type = 'tool_output'
                     AND payload->>'tool_name' = 'context_tx'
                     AND left(COALESCE(payload->>'text', ''), 22) <> 'Tool execution failed:'
                     AND left(COALESCE(payload->>'text', ''), 24) <> 'Tool execution rejected:'
                     AND left(COALESCE(payload->>'text', ''), 5) <> '执行失败:'
                     AND left(COALESCE(payload->>'text', ''), 5) <> '执行拒绝:'
                 )
               ON CONFLICT(event_id) DO NOTHING"#,
        )
        .execute(&mut *tx)
        .await?;
        const CONTEXT_PAGE_LIMIT: usize = 128;
        const RETIRED_PAGE_LIMIT: usize = 256;
        let mut after_context_id: Option<String> = None;
        loop {
            let context_ids = self
                .context_db
                .load_context_ids_page_in_transaction(
                    &mut tx,
                    after_context_id.as_deref(),
                    CONTEXT_PAGE_LIMIT,
                )
                .await?;
            if context_ids.is_empty() {
                break;
            }
            after_context_id = context_ids.last().cloned();
            for context_id in context_ids {
                let mut cursor: Option<(i64, String)> = None;
                loop {
                    let page = self
                        .context_db
                        .load_retired_event_ids_page_for_context_in_transaction(
                            &mut tx,
                            &context_id,
                            cursor
                                .as_ref()
                                .map(|(order_key, node_id)| (*order_key, node_id.as_str())),
                            RETIRED_PAGE_LIMIT,
                        )
                        .await?;
                    if page.is_empty() {
                        break;
                    }
                    cursor = page
                        .last()
                        .map(|(order_key, node_id, _)| (*order_key, node_id.clone()));
                    for (_, _, event_id) in page {
                        sqlx::query(
                            "DELETE FROM session_projections WHERE context_id = $1 AND event_id = $2",
                        )
                        .bind(&context_id)
                        .bind(&event_id)
                        .execute(&mut *tx)
                        .await?;
                    }
                }
            }
        }
        tx.commit().await?;
        Ok(())
    }

    async fn migrate_terminal_delivery_observations(&self) -> Result<(), StoreError> {
        const PAGE_SIZE: i64 = 256;
        const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
        let mut tx = self.pool.begin().await?;
        let mut after_sequence: Option<i64> = None;
        loop {
            let size_rows: Vec<(i64, i64)> = if let Some(after_sequence) = after_sequence {
                sqlx::query_as(
                    r#"SELECT sequence, COALESCE(octet_length(payload::text), 0)::BIGINT
                       FROM events
                       WHERE topic = 'session/io_state'
                         AND context_id IS NOT NULL
                         AND session_id IS NOT NULL
                         AND sequence > $1
                       ORDER BY sequence ASC
                       LIMIT $2"#,
                )
                .bind(after_sequence)
                .bind(PAGE_SIZE)
                .fetch_all(&mut *tx)
                .await?
            } else {
                sqlx::query_as(
                    r#"SELECT sequence, COALESCE(octet_length(payload::text), 0)::BIGINT
                       FROM events
                       WHERE topic = 'session/io_state'
                         AND context_id IS NOT NULL
                         AND session_id IS NOT NULL
                       ORDER BY sequence ASC
                       LIMIT $1"#,
                )
                .bind(PAGE_SIZE)
                .fetch_all(&mut *tx)
                .await?
            };
            if size_rows.is_empty() {
                break;
            }
            let mut total_bytes: usize = 0;
            let mut cutoff_sequence: Option<i64> = None;
            for (sequence, byte_len) in size_rows {
                let entry_bytes = usize::try_from(byte_len.max(0)).unwrap_or(usize::MAX);
                if cutoff_sequence.is_some()
                    && total_bytes.saturating_add(entry_bytes) > MAX_PAGE_BYTES
                {
                    break;
                }
                total_bytes = total_bytes.saturating_add(entry_bytes);
                cutoff_sequence = Some(sequence);
            }
            let cutoff_sequence =
                cutoff_sequence.expect("non-empty size_rows yields cutoff_sequence");
            let rows = if let Some(after_sequence) = after_sequence {
                sqlx::query(
                    r#"SELECT sequence, id, context_id, timestamp, actor, type, topic, payload
                       FROM events
                       WHERE topic = 'session/io_state'
                         AND context_id IS NOT NULL
                         AND session_id IS NOT NULL
                         AND sequence > $1
                         AND sequence <= $2
                       ORDER BY sequence ASC"#,
                )
                .bind(after_sequence)
                .bind(cutoff_sequence)
                .fetch_all(&mut *tx)
                .await?
            } else {
                sqlx::query(
                    r#"SELECT sequence, id, context_id, timestamp, actor, type, topic, payload
                       FROM events
                       WHERE topic = 'session/io_state'
                         AND context_id IS NOT NULL
                         AND session_id IS NOT NULL
                         AND sequence <= $1
                       ORDER BY sequence ASC"#,
                )
                .bind(cutoff_sequence)
                .fetch_all(&mut *tx)
                .await?
            };
            if rows.is_empty() {
                break;
            }
            after_sequence = Some(cutoff_sequence);
            for row in rows {
                let context_id: String = row.get("context_id");
                let event_id: String = row.get("id");
                if self
                    .context_db
                    .is_event_retired_in_transaction(&mut tx, &context_id, &event_id)
                    .await?
                {
                    continue;
                }
                let event = Event {
                    id: event_id,
                    sequence: None,
                    timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: serde_json::from_value(row.get("payload"))?,
                };
                project_observation_in_tx(&mut tx, &event).await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    async fn reindex_readable_assistant_calls(&self) -> Result<(), StoreError> {
        // Page by the immutable primary sequence. No payloads cross into
        // Rust, and a newer pending claim is never overwritten.
        let mut cursor: i64 = 0;
        let high: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(sequence),0) FROM events")
            .fetch_one(&self.pool)
            .await?;
        while cursor < high {
            let next: Option<i64> = sqlx::query_scalar(
                r#"WITH page AS MATERIALIZED (
                     SELECT sequence,id,context_id,topic FROM events
                     WHERE sequence>$1 AND sequence<=$2 ORDER BY sequence LIMIT 1024
                   ), queued AS (
                     INSERT INTO recall_projection_outbox
                       (context_id,document_kind,document_id,generation,document_json,
                        status,attempts,available_at,created_at,updated_at)
                     SELECT e.context_id,'event',e.id,e.sequence,jsonb_build_object('retired',d.retired),
                            'pending',0,$3,$3,$3
                     FROM page e JOIN recall_documents d ON d.context_id=e.context_id
                       AND d.document_kind='event' AND d.document_id=e.id
                     WHERE e.topic='chat/assistant_call'
                     ON CONFLICT(context_id,document_kind,document_id) DO NOTHING
                   ) SELECT MAX(sequence) FROM page"#,
            ).bind(cursor).bind(high).bind(now_text()).fetch_one(&self.pool).await?;
            let Some(next) = next else { break };
            cursor = next;
        }
        Ok(())
    }

    async fn migrate_tool_call_history(&self) -> Result<(), StoreError> {
        const PAGE_SIZE: usize = 256;
        let limit = PAGE_SIZE as i64;
        let mut tx = self.pool.begin().await?;
        let now = now_text();
        let mut after_sequence: Option<i64> = None;
        loop {
            let rows = if let Some(after_sequence) = after_sequence {
                sqlx::query(
                    r#"SELECT e.sequence, e.id, e.context_id, e.session_id
                       FROM events e
                       WHERE e.topic = 'chat/assistant_call'
                         AND e.context_id IS NOT NULL
                         AND jsonb_typeof(e.payload->'tool_calls') = 'array'
                         AND jsonb_array_length(e.payload->'tool_calls') > 0
                         AND e.sequence > $1
                       ORDER BY e.sequence ASC
                       LIMIT $2"#,
                )
                .bind(after_sequence)
                .bind(limit)
                .fetch_all(&mut *tx)
                .await?
            } else {
                sqlx::query(
                    r#"SELECT e.sequence, e.id, e.context_id, e.session_id
                       FROM events e
                       WHERE e.topic = 'chat/assistant_call'
                         AND e.context_id IS NOT NULL
                         AND jsonb_typeof(e.payload->'tool_calls') = 'array'
                         AND jsonb_array_length(e.payload->'tool_calls') > 0
                       ORDER BY e.sequence ASC
                       LIMIT $1"#,
                )
                .bind(limit)
                .fetch_all(&mut *tx)
                .await?
            };
            if rows.is_empty() {
                break;
            }
            let page_len = rows.len();
            after_sequence = rows.last().map(|row| row.get::<i64, _>("sequence"));
            for row in rows {
                let event_id: String = row.get("id");
                let context_id: String = row.get("context_id");
                if self
                    .context_db
                    .is_event_retired_in_transaction(&mut tx, &context_id, &event_id)
                    .await?
                {
                    continue;
                }
                let sequence: i64 = row.get("sequence");
                if let Some(session_id) = row.get::<Option<String>, _>("session_id") {
                    sqlx::query(
                        r#"INSERT INTO session_projections
                           (event_id, context_id, session_id, event_sequence)
                           VALUES ($1, $2, $3, $4)
                           ON CONFLICT(event_id) DO NOTHING"#,
                    )
                    .bind(&event_id)
                    .bind(&context_id)
                    .bind(session_id)
                    .bind(sequence)
                    .execute(&mut *tx)
                    .await?;
                }
                sqlx::query(
                    r#"INSERT INTO recall_projection_outbox
                       (context_id, document_kind, document_id, generation, document_json,
                        status, attempts, available_at, claimed_by, claim_expires_at,
                        last_error, created_at, updated_at)
                       VALUES ($1, 'event', $2, GREATEST($3, 1),
                               jsonb_build_object('retired', FALSE),
                               'pending', 0, $4, NULL, NULL, NULL, $4, $4)
                       ON CONFLICT(context_id, document_kind, document_id) DO NOTHING"#,
                )
                .bind(&context_id)
                .bind(&event_id)
                .bind(sequence)
                .bind(&now)
                .execute(&mut *tx)
                .await?;
            }
            if page_len < PAGE_SIZE {
                break;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    async fn migrate_session_projection_sequences(&self) -> Result<(), StoreError> {
        sqlx::query(
            "ALTER TABLE session_projections ADD COLUMN IF NOT EXISTS event_sequence BIGINT",
        )
        .execute(&self.pool)
        .await?;
        loop {
            let updated = sqlx::query(
                r#"WITH page AS (
                     SELECT event_id FROM session_projections
                     WHERE event_sequence IS NULL
                     ORDER BY event_id
                     LIMIT 1000
                   )
                   UPDATE session_projections projection
                   SET event_sequence = events.sequence
                   FROM events, page
                   WHERE projection.event_id = page.event_id
                     AND events.id = projection.event_id"#,
            )
            .execute(&self.pool)
            .await?
            .rows_affected();
            if updated == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_pg_session_projections_context_session_sequence
               ON session_projections(context_id, session_id, event_sequence)"#,
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("ALTER TABLE session_projections ALTER COLUMN event_sequence SET NOT NULL")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn migrate_sql_performance_indexes(&self) -> Result<(), StoreError> {
        for statement in [
            r#"CREATE INDEX IF NOT EXISTS idx_pg_threads_context_open_created
               ON threads(context_id, created_at, id) WHERE status = 'open'"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_threads_open_updated
               ON threads(updated_at, id) WHERE status = 'open'"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_thread_activations_context_active_created
               ON thread_activations(context_id, created_at, id)
               WHERE status IN ('queued', 'running')"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_thread_activations_active_updated
               ON thread_activations(updated_at, id)
               WHERE status IN ('queued', 'running')"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_execution_jobs_context_active_created
               ON execution_jobs(context_id, created_at, id)
               WHERE status IN ('queued', 'waiting_approval', 'running')"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_execution_jobs_tool_status
               ON execution_jobs(tool_name, status, created_at, id)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_plan_executions_wait_kind
               ON plan_executions(pending_kind, status, lease_expires_at, created_at, id)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_execution_targets_kind_provider_status
               ON execution_targets(kind, provider_node_id, status, updated_at, id)"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }
        Ok(())
    }

    /// Installs the same directory-domain invariants enforced by SQLite on
    /// existing PostgreSQL databases. Constraints are added NOT VALID first so
    /// the schema change takes only a brief metadata lock; VALIDATE then scans
    /// existing rows without blocking concurrent writes.
    async fn migrate_directory_domain_constraints(&self) -> Result<(), StoreError> {
        for (table, constraint, expression) in [
            (
                "agents",
                "agents_status_domain",
                "status IN ('active', 'archived')",
            ),
            (
                "cognitive_contexts",
                "cognitive_contexts_status_domain",
                "status IN ('active', 'archived')",
            ),
            (
                "cognitive_contexts",
                "cognitive_contexts_token_budget_revision_nonnegative",
                "token_budget_revision >= 0",
            ),
            (
                "sessions",
                "sessions_status_domain",
                "status IN ('active', 'archived')",
            ),
            (
                "sessions",
                "sessions_attention_state_domain",
                "attention_state IN ('active', 'retired')",
            ),
            (
                "sessions",
                "sessions_context_sharing_domain",
                "context_sharing IN ('shared', 'isolated')",
            ),
            (
                "sessions",
                "sessions_attention_revision_nonnegative",
                "attention_revision >= 0",
            ),
            (
                "sessions",
                "sessions_mount_kind_domain",
                "mount_kind IN ('existing_context', 'new_blank_context', 'new_context_from_mind', 'delegation_projection')",
            ),
        ] {
            sqlx::query(&format!(
                r#"DO $$
                   BEGIN
                     IF NOT EXISTS (
                       SELECT 1 FROM pg_constraint
                       WHERE conname = '{constraint}'
                         AND conrelid = '{table}'::regclass
                     ) THEN
                       ALTER TABLE {table}
                         ADD CONSTRAINT {constraint} CHECK ({expression}) NOT VALID;
                     END IF;
                   END
                   $$"#,
            ))
            .execute(&self.pool)
            .await?;
            sqlx::query(&format!(
                "ALTER TABLE {table} VALIDATE CONSTRAINT {constraint}"
            ))
            .execute(&self.pool)
            .await?;
        }
        Ok(())
    }

    /// Brings PostgreSQL's persisted Runtime domains in line with SQLite.
    ///
    /// The Rust decoders already reject values outside these domains, but a
    /// database constraint is the last line of defence for manual SQL,
    /// partially-upgraded deployments, and future write paths. Historical
    /// Activation spellings are canonicalized before validation; no business
    /// record is discarded by this migration.
    async fn migrate_core_domain_constraints(&self) -> Result<(), StoreError> {
        for statement in [
            r#"UPDATE threads
               SET kind = CASE kind
                   WHEN 'dialogue' THEN 'dialogue_turn'
                   WHEN 'work' THEN 'execution'
                   WHEN 'objective' THEN 'execution'
                   WHEN 'delegation' THEN 'execution'
                   ELSE kind
               END,
                   status = CASE status
                   WHEN 'active' THEN 'open'
                   WHEN 'waiting' THEN 'open'
                   ELSE status
               END
               WHERE kind IN ('dialogue', 'work', 'objective', 'delegation')
                  OR status IN ('active', 'waiting')"#,
            r#"UPDATE thread_activations
               SET status = 'completed'
               WHERE status IN ('waiting_tool', 'waiting_external', 'succeeded')"#,
        ] {
            sqlx::query(statement).execute(&self.pool).await?;
        }

        for (table, constraint, expression) in [
            (
                "runtime_timers",
                "runtime_timers_generation_nonnegative",
                "generation >= 0",
            ),
            (
                "runtime_timers",
                "runtime_timers_kind_domain",
                "kind IN ('schedule', 'objective_wait', 'objective_lease', 'background_wake', 'thread_wait', 'activation_lease', 'delivery_flush')",
            ),
            (
                "runtime_timers",
                "runtime_timers_status_domain",
                "status IN ('pending', 'claimed', 'fired', 'cancelled')",
            ),
            (
                "objectives",
                "objectives_revision_positive",
                "revision >= 1",
            ),
            (
                "objectives",
                "objectives_status_domain",
                "status IN ('active', 'paused', 'blocked', 'completed', 'cancelled', 'failed')",
            ),
            (
                "objectives",
                "objectives_continuation_sequence_nonnegative",
                "continuation_sequence >= 0",
            ),
            (
                "objectives",
                "objectives_tokens_used_nonnegative",
                "tokens_used >= 0",
            ),
            (
                "objectives",
                "objectives_time_used_seconds_nonnegative",
                "time_used_seconds >= 0",
            ),
            ("threads", "threads_revision_positive", "revision >= 1"),
            (
                "threads",
                "threads_generation_positive",
                "generation >= 1",
            ),
            (
                "threads",
                "threads_kind_domain",
                "kind IN ('dialogue_turn', 'execution', 'delivery')",
            ),
            (
                "threads",
                "threads_status_domain",
                "status IN ('open', 'completed', 'failed', 'cancelled')",
            ),
            (
                "threads",
                "threads_control_state_domain",
                "control_state IN ('active', 'paused')",
            ),
            (
                "threads",
                "threads_lifetime_domain",
                "lifetime IN ('attached', 'durable', 'disposable')",
            ),
            (
                "threads",
                "threads_supervisor_kind_domain",
                "supervisor_kind IN ('thread', 'evaluation', 'objective', 'runtime', 'none', 'legacy')",
            ),
            (
                "threads",
                "threads_supervision_generation_positive",
                "supervision_generation >= 1",
            ),
            (
                "threads",
                "threads_delivery_status_domain",
                "delivery_status IN ('none', 'pending', 'deferred', 'delivered')",
            ),
            (
                "thread_activations",
                "thread_activations_revision_positive",
                "revision >= 1",
            ),
            (
                "thread_activations",
                "thread_activations_generation_positive",
                "generation >= 1",
            ),
            (
                "thread_activations",
                "thread_activations_trigger_sequence_nonnegative",
                "trigger_sequence >= 0",
            ),
            (
                "thread_activations",
                "thread_activations_status_domain",
                "status IN ('queued', 'running', 'completed', 'cancelled', 'failed')",
            ),
            (
                "execution_jobs",
                "execution_jobs_revision_positive",
                "revision >= 1",
            ),
            (
                "execution_jobs",
                "execution_jobs_status_domain",
                "status IN ('queued', 'waiting_approval', 'running', 'succeeded', 'failed', 'cancelled', 'lost')",
            ),
            (
                "execution_jobs",
                "execution_jobs_retry_safety_domain",
                "retry_safety IN ('idempotent', 'reconcile_required', 'at_most_once')",
            ),
            (
                "action_groups",
                "action_groups_revision_positive",
                "revision >= 1",
            ),
            (
                "action_groups",
                "action_groups_status_domain",
                "status IN ('running', 'settled', 'cancelled', 'lost')",
            ),
            (
                "action_group_members",
                "action_group_members_status_domain",
                "status IN ('pending', 'succeeded', 'failed', 'cancelled', 'lost', 'skipped')",
            ),
            (
                "action_group_members",
                "action_group_members_result_invariant",
                "(status = 'pending' AND result_event_id IS NULL) OR (status <> 'pending' AND result_event_id IS NOT NULL)",
            ),
            (
                "approval_requests",
                "approval_requests_revision_positive",
                "revision >= 1",
            ),
            (
                "approval_requests",
                "approval_requests_status_domain",
                "status IN ('pending_auto', 'pending_human', 'allowed', 'denied', 'cancelled')",
            ),
        ] {
            add_and_validate_postgres_check(&self.pool, table, constraint, expression).await?;
        }

        add_and_validate_postgres_foreign_key(
            &self.pool,
            "sessions",
            "sessions_parent_session_fk",
            "FOREIGN KEY (parent_session_id) REFERENCES sessions(id)",
        )
        .await?;
        Ok(())
    }
}

pub(in crate::memory::postgres) async fn add_and_validate_postgres_check(
    pool: &PgPool,
    table: &str,
    constraint: &str,
    expression: &str,
) -> Result<(), StoreError> {
    add_and_validate_postgres_constraint(pool, table, constraint, &format!("CHECK ({expression})"))
        .await
}

pub(in crate::memory::postgres) async fn add_and_validate_postgres_foreign_key(
    pool: &PgPool,
    table: &str,
    constraint: &str,
    definition: &str,
) -> Result<(), StoreError> {
    add_and_validate_postgres_constraint(pool, table, constraint, definition).await
}

pub(in crate::memory::postgres) async fn add_and_validate_postgres_constraint(
    pool: &PgPool,
    table: &str,
    constraint: &str,
    definition: &str,
) -> Result<(), StoreError> {
    // Every caller supplies compile-time identifiers and SQL fragments. Keep
    // the helper private so dynamic/user input can never reach this DDL.
    sqlx::query(&format!(
        r#"DO $$
           BEGIN
             IF NOT EXISTS (
               SELECT 1 FROM pg_constraint
               WHERE conname = '{constraint}'
                 AND conrelid = '{table}'::regclass
             ) THEN
               ALTER TABLE {table}
                 ADD CONSTRAINT {constraint} {definition} NOT VALID;
             END IF;
           END
           $$"#,
    ))
    .execute(pool)
    .await?;
    sqlx::query(&format!(
        "ALTER TABLE {table} VALIDATE CONSTRAINT {constraint}"
    ))
    .execute(pool)
    .await?;
    Ok(())
}

impl crate::memory::RuntimeStore for PostgresStore {
    fn worker_coordination_mode(&self) -> crate::memory::WorkerCoordinationMode {
        crate::memory::WorkerCoordinationMode::SharedLeases
    }

    fn storage_pool_metrics(&self) -> Option<crate::memory::StoragePoolMetricsSnapshot> {
        Some(crate::memory::StoragePoolMetricsSnapshot {
            backend: "postgres".to_string(),
            size: self.pool.size(),
            idle: self.pool.num_idle(),
            max_connections: self.pool.options().get_max_connections(),
        })
    }
}

#[cfg(test)]
mod discussion_query_tests;
#[cfg(test)]
mod tests;
