//! PostgreSQL service-store foundation.
//!
//! This module is growing from the Context transaction authority outward:
//! immutable Events, Mind Projection/head CAS, snapshots, Session attention,
//! physical Timer leases, scheduler control-plane state and Objective
//! evaluation leases have complete PostgreSQL semantics. Selection remains an
//! explicit product configuration; merely defining a PostgreSQL URL never
//! changes the active backend.

mod stage_catalog;

use crate::config::CognitiveStoreBackend;
use crate::context_store::{ContextStateCommit, ContextStateHead, ContextStateRecord};
use crate::event::Event;
use crate::memory::{
    causal_payload_string, cognitive_projections_equivalent, cognitive_store_migration_required,
    decode_legacy_context_state, select_initial_cognitive_projection,
    AttentionAcknowledgementRecord, CognitiveClockStore, ContextActivationCausalitySnapshot,
    ContextCapabilityBindingMutation, ContextCapabilityBindingRecord,
    ContextCapabilityBindingStore, ContextCognitiveClock, ContextEncodingStateSnapshot,
    ContextExecutionResourcesSnapshot, ContextRuntimeDirectoryRequest,
    ContextRuntimeDirectorySnapshot, ContextRuntimeSchedulerSnapshot,
    ContextRuntimeSessionExclusions, ContextRuntimeSnapshotStore, ContextStateSummary,
    ContextStore, EventAppend, EventStore, MindProjectionCommit, MindProjectionHead,
    MindProjectionRecord, MindProjectionStore, MindSnapshotRecord, NewMindProjection, NewObjective,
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
use crate::memory::{ObjectiveActivationAdmission, ObjectiveApprovalWait};
use crate::observability::Observability;
use crate::scheduler::{
    objective_wait_dependency_key, stable_scheduler_dependency_id, SchedulerDependencyKind,
    SchedulerDependencyOwnerKind,
};
use chrono::{DateTime, Utc};
use serde_json::Value as JsonValue;
use sqlx::pool::PoolConnection;
use sqlx::postgres::{PgConnectOptions, PgConnection, PgListener, PgPoolOptions, PgRow};
use sqlx::{ConnectOptions, Connection, PgPool, Postgres, QueryBuilder, Row};
use std::collections::BTreeSet;
use std::future::Future;
use std::sync::Arc;
use tokio::sync::Notify;

type StoreError = Box<dyn std::error::Error + Send + Sync>;
super::lanes::lane_migration!(sqlx::Postgres, false);
super::lanes::lane_projection!(sqlx::Postgres);
super::lanes::lane_reads!(sqlx::Postgres);

// Stable database-scoped lock for schema installation. It is held on a
// dedicated connection so a Store configured with a one-connection pool can
// still migrate without deadlocking itself.
pub(crate) const SCHEMA_MIGRATION_LOCK: i64 = 0x4D4F_5250_485A_0001_i64;
const COGNITIVE_STORE_SWITCH_LOCK: i64 = 0x4D4F_5250_485A_0002_i64;
const THREAD_SIGNAL_NOTIFY_CHANNEL: &str = "morphz_thread_signal_change";
const EDGE_COMMAND_NOTIFY_CHANNEL: &str = "morphz_edge_command_change";
const EVENT_NOTIFY_CHANNEL: &str = "morphz_durable_event_change";

mod action_group;
mod activation;
mod activation_approval_wait;
mod agent_provider;
mod approval;
mod custom;
mod delegation;
mod delivery;
mod edge;
mod execution;
mod harness_retention;
mod objective_approval_wait;
mod plan_execution;
mod schedule;
mod scheduler;
mod session;
mod target;
mod terminal;
mod thread;
mod thread_group;
mod user_input;

pub struct PostgresStore {
    pool: PgPool,
    observability: Arc<Observability>,
    edge_command_notify: Arc<Notify>,
    thread_signal_notify: Arc<Notify>,
    event_change_notify: Arc<tokio::sync::watch::Sender<u64>>,
    #[cfg(feature = "context-db")]
    context_db: Option<crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter>,
}

#[cfg(feature = "context-db")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PostgresContextDbLegacyMigrationReport {
    pub discovered: usize,
    pub imported: usize,
    pub already_authoritative: usize,
}

#[cfg(feature = "context-db")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PostgresCognitiveStoreTransitionReport {
    pub previous: Option<CognitiveStoreBackend>,
    pub selected: CognitiveStoreBackend,
    pub synchronized: usize,
}

#[cfg(feature = "context-db")]
async fn load_postgres_cognitive_projection(
    transaction: &mut sqlx::Transaction<'_, Postgres>,
    context_db: &crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter,
    backend: CognitiveStoreBackend,
    context_id: &str,
) -> Result<Option<MindProjectionRecord>, StoreError> {
    match backend {
        CognitiveStoreBackend::ContextDb => Ok(context_db
            .load_projection_in_transaction(transaction, context_id)
            .await?),
        CognitiveStoreBackend::Legacy => {
            let Some(record) = get_projection(&mut **transaction, context_id).await? else {
                return Ok(None);
            };
            let canonical =
                crate::context_db_runtime::canonicalize_legacy_projection(&NewMindProjection {
                    context_id: record.context_id.clone(),
                    revision: record.revision,
                    state: record.state.clone(),
                    state_hash: record.state_hash.clone(),
                    head_event_id: record.head_event_id.clone(),
                    recall_documents: Vec::new(),
                })?;
            Ok(Some(MindProjectionRecord {
                context_id: canonical.context_id,
                revision: canonical.revision,
                state: canonical.state,
                state_hash: canonical.state_hash,
                head_event_id: canonical.head_event_id,
                updated_at: record.updated_at,
            }))
        }
    }
}

#[cfg(feature = "context-db")]
async fn write_postgres_cognitive_projection(
    transaction: &mut sqlx::Transaction<'_, Postgres>,
    context_db: &crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter,
    backend: CognitiveStoreBackend,
    projection: &MindProjectionRecord,
) -> Result<(), StoreError> {
    match backend {
        CognitiveStoreBackend::ContextDb => {
            let projection_input = NewMindProjection {
                context_id: projection.context_id.clone(),
                revision: projection.revision,
                state: projection.state.clone(),
                state_hash: projection.state_hash.clone(),
                head_event_id: projection.head_event_id.clone(),
                recall_documents: Vec::new(),
            };
            if context_db
                .load_projection_in_transaction(transaction, &projection.context_id)
                .await?
                .is_some()
            {
                context_db
                    .sync_projection_in_transaction(
                        transaction,
                        &projection_input,
                        projection.updated_at,
                    )
                    .await?;
            } else {
                context_db
                    .install_projection_in_transaction(
                        transaction,
                        &projection_input,
                        projection.updated_at,
                    )
                    .await?;
            }
        }
        CognitiveStoreBackend::Legacy => {
            let revision = i64::try_from(projection.revision)
                .map_err(|_| "Mind Projection revision exceeds PostgreSQL BIGINT")?;
            let updated_at = projection
                .updated_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            sqlx::query(
                r#"INSERT INTO context_heads
                   (context_id, revision, projection_hash, head_event_id, updated_at)
                   VALUES ($1, $2, $3, $4, $5)
                   ON CONFLICT(context_id) DO UPDATE SET
                     revision = excluded.revision,
                     projection_hash = excluded.projection_hash,
                     head_event_id = excluded.head_event_id,
                     updated_at = excluded.updated_at"#,
            )
            .bind(&projection.context_id)
            .bind(revision)
            .bind(&projection.state_hash)
            .bind(&projection.head_event_id)
            .bind(&updated_at)
            .execute(&mut **transaction)
            .await?;
            sqlx::query(
                r#"INSERT INTO mind_projections
                   (context_id, revision, state_json, state_hash, updated_at)
                   VALUES ($1, $2, $3, $4, $5)
                   ON CONFLICT(context_id) DO UPDATE SET
                     revision = excluded.revision,
                     state_json = excluded.state_json,
                     state_hash = excluded.state_hash,
                     updated_at = excluded.updated_at"#,
            )
            .bind(&projection.context_id)
            .bind(revision)
            .bind(&projection.state)
            .bind(&projection.state_hash)
            .bind(updated_at)
            .execute(&mut **transaction)
            .await?;
        }
    }
    Ok(())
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

    /// Opens a compatible writer only when Session IO is explicitly enabled.
    /// The operator, not this constructor, installs the database fence.
    pub async fn new_for_runtime(
        database_url: &str,
        max_connections: u32,
        observability: Arc<Observability>,
        cognitive_store: CognitiveStoreBackend,
        session_io: bool,
    ) -> Result<Self, StoreError> {
        #[cfg(not(feature = "context-db"))]
        if cognitive_store == CognitiveStoreBackend::ContextDb {
            return Err(
                "storage.cognitive_store=context_db requires a ContextDB-enabled binary".into(),
            );
        }
        let store =
            Self::connect_for_runtime(database_url, max_connections, observability, session_io)
                .await?;
        #[cfg(feature = "context-db")]
        {
            let mut store = store;
            let context_db =
                crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::attach(
                    store.pool.clone(),
                )
                .await?;
            store
                .validate_cognitive_store_selection(&context_db, cognitive_store)
                .await?;
            if cognitive_store == CognitiveStoreBackend::ContextDb {
                store.context_db = Some(context_db);
            }
            Ok(store)
        }
        #[cfg(not(feature = "context-db"))]
        Ok(store)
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
        let store = Self {
            pool,
            observability,
            edge_command_notify: Arc::new(Notify::new()),
            thread_signal_notify: Arc::new(Notify::new()),
            event_change_notify: Arc::new(tokio::sync::watch::channel(0).0),
            #[cfg(feature = "context-db")]
            context_db: None,
        };
        let migrations = async {
            store.ensure_schema_migrations().await?;
            store
                .run_versioned_migration(
                    "20260718_01_supported_capabilities",
                    store.migrate_supported_capabilities(),
                )
                .await?;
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
                    "20260719_01_session_projections",
                    store.migrate_session_projections(),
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
            store
                .run_versioned_migration(
                    "20260815_01_recall_whole_document_index",
                    store.migrate_recall_whole_document_index(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260815_02_recall_whole_document_event_backfill",
                    store.enqueue_recall_whole_document_event_backfill(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20260820_01_tool_call_history",
                    store.migrate_tool_call_history(),
                )
                .await?;
            store
                .run_versioned_migration(
                    "20261018_01_terminal_delivery_observations",
                    store.migrate_terminal_delivery_observations(),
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
            Ok::<(), StoreError>(())
        }
        .await;
        let unlock = sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(SCHEMA_MIGRATION_LOCK)
            .execute(&mut migration_lock)
            .await;
        migrations?;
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

    /// Builds the PostgreSQL Runtime Store with ContextDB as the single
    /// authoritative current-Mind representation. Startup never imports an
    /// opaque legacy projection: an operator must run the explicit migration
    /// first, making rollback and verification a deliberate deployment step.
    #[cfg(feature = "context-db")]
    pub async fn new_with_context_db(
        database_url: &str,
        max_connections: u32,
        observability: Arc<Observability>,
    ) -> Result<Self, StoreError> {
        let mut store =
            Self::new_with_observability(database_url, max_connections, observability).await?;
        let context_db =
            crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::attach(
                store.pool.clone(),
            )
            .await?;
        store
            .validate_cognitive_store_selection(&context_db, CognitiveStoreBackend::ContextDb)
            .await?;
        store.context_db = Some(context_db);
        Ok(store)
    }

    #[cfg(feature = "context-db")]
    pub async fn new_with_legacy(
        database_url: &str,
        max_connections: u32,
        observability: Arc<Observability>,
    ) -> Result<Self, StoreError> {
        let store =
            Self::new_with_observability(database_url, max_connections, observability).await?;
        let context_db =
            crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::attach(
                store.pool.clone(),
            )
            .await?;
        store
            .validate_cognitive_store_selection(&context_db, CognitiveStoreBackend::Legacy)
            .await?;
        Ok(store)
    }

    #[cfg(feature = "context-db")]
    pub async fn migrate_cognitive_store(
        database_url: &str,
        max_connections: u32,
        selected: CognitiveStoreBackend,
    ) -> Result<PostgresCognitiveStoreTransitionReport, StoreError> {
        let store = Self::new(database_url, max_connections).await?;
        let context_db =
            crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::attach(
                store.pool.clone(),
            )
            .await?;
        store
            .transition_cognitive_store(&context_db, selected)
            .await
    }

    #[cfg(feature = "context-db")]
    async fn validate_cognitive_store_selection(
        &self,
        context_db: &crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter,
        selected: CognitiveStoreBackend,
    ) -> Result<(), StoreError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(COGNITIVE_STORE_SWITCH_LOCK)
            .execute(&mut *transaction)
            .await?;
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS cognitive_store_control (
                   singleton SMALLINT PRIMARY KEY CHECK(singleton = 1),
                   active_store TEXT NOT NULL CHECK(active_store IN ('context_db', 'legacy')),
                   updated_at TEXT NOT NULL
               )"#,
        )
        .execute(&mut *transaction)
        .await?;
        let previous = sqlx::query_scalar::<_, String>(
            "SELECT active_store FROM cognitive_store_control WHERE singleton = 1 FOR UPDATE",
        )
        .fetch_optional(&mut *transaction)
        .await?
        .map(|value| CognitiveStoreBackend::parse(&value))
        .transpose()?;
        if let Some(previous) = previous {
            if previous != selected {
                return Err(cognitive_store_migration_required(previous, selected).into());
            }
            transaction.commit().await?;
            return Ok(());
        }

        let legacy_ids = sqlx::query_scalar::<_, String>(
            r#"SELECT context_id FROM context_heads
               UNION
               SELECT context_id FROM mind_projections
               ORDER BY context_id"#,
        )
        .fetch_all(&mut *transaction)
        .await?
        .into_iter()
        .collect::<BTreeSet<_>>();
        let context_db_ids = sqlx::query_scalar::<_, String>(
            "SELECT context_id FROM experimental_contextdb_contexts ORDER BY context_id",
        )
        .fetch_all(&mut *transaction)
        .await?
        .into_iter()
        .collect::<BTreeSet<_>>();
        let (selected_ids, other_ids) = match selected {
            CognitiveStoreBackend::ContextDb => (&context_db_ids, &legacy_ids),
            CognitiveStoreBackend::Legacy => (&legacy_ids, &context_db_ids),
        };
        let can_adopt_without_migration = if other_ids.is_empty() {
            true
        } else if selected_ids == other_ids {
            let mut equivalent = true;
            for context_id in selected_ids {
                let selected_projection = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    selected,
                    context_id,
                )
                .await?;
                let other_projection = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    match selected {
                        CognitiveStoreBackend::ContextDb => CognitiveStoreBackend::Legacy,
                        CognitiveStoreBackend::Legacy => CognitiveStoreBackend::ContextDb,
                    },
                    context_id,
                )
                .await?;
                if !matches!(
                    (selected_projection.as_ref(), other_projection.as_ref()),
                    (Some(left), Some(right)) if cognitive_projections_equivalent(left, right)
                ) {
                    equivalent = false;
                    break;
                }
            }
            equivalent
        } else {
            false
        };
        if !can_adopt_without_migration {
            let source = match selected {
                CognitiveStoreBackend::ContextDb => CognitiveStoreBackend::Legacy,
                CognitiveStoreBackend::Legacy => CognitiveStoreBackend::ContextDb,
            };
            return Err(cognitive_store_migration_required(source, selected).into());
        }
        sqlx::query(
            r#"INSERT INTO cognitive_store_control(singleton, active_store, updated_at)
               VALUES (1, $1, $2)"#,
        )
        .bind(selected.as_str())
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(())
    }

    #[cfg(feature = "context-db")]
    async fn transition_cognitive_store(
        &self,
        context_db: &crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter,
        selected: CognitiveStoreBackend,
    ) -> Result<PostgresCognitiveStoreTransitionReport, StoreError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(COGNITIVE_STORE_SWITCH_LOCK)
            .execute(&mut *transaction)
            .await?;
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS cognitive_store_control (
                   singleton SMALLINT PRIMARY KEY CHECK(singleton = 1),
                   active_store TEXT NOT NULL CHECK(active_store IN ('context_db', 'legacy')),
                   updated_at TEXT NOT NULL
               )"#,
        )
        .execute(&mut *transaction)
        .await?;
        let previous = sqlx::query_scalar::<_, String>(
            "SELECT active_store FROM cognitive_store_control WHERE singleton = 1 FOR UPDATE",
        )
        .fetch_optional(&mut *transaction)
        .await?
        .map(|value| CognitiveStoreBackend::parse(&value))
        .transpose()?;

        if previous == Some(selected) {
            transaction.commit().await?;
            return Ok(PostgresCognitiveStoreTransitionReport {
                previous,
                selected,
                synchronized: 0,
            });
        }

        let legacy_ids = sqlx::query_scalar::<_, String>(
            r#"SELECT context_id FROM context_heads
               UNION
               SELECT context_id FROM mind_projections
               ORDER BY context_id"#,
        )
        .fetch_all(&mut *transaction)
        .await?
        .into_iter()
        .collect::<BTreeSet<_>>();
        let context_db_ids = sqlx::query_scalar::<_, String>(
            "SELECT context_id FROM experimental_contextdb_contexts ORDER BY context_id",
        )
        .fetch_all(&mut *transaction)
        .await?
        .into_iter()
        .collect::<BTreeSet<_>>();

        let mut synchronized = 0;
        if let Some(previous) = previous {
            let (source_ids, target_ids) = match previous {
                CognitiveStoreBackend::ContextDb => (&context_db_ids, &legacy_ids),
                CognitiveStoreBackend::Legacy => (&legacy_ids, &context_db_ids),
            };
            let target_only = target_ids
                .difference(source_ids)
                .cloned()
                .collect::<Vec<_>>();
            if !target_only.is_empty() {
                return Err(format!(
                    "cannot switch cognitive Store from '{}' to '{}': inactive Store contains Context(s) absent from the active authority: {}",
                    previous.as_str(),
                    selected.as_str(),
                    target_only.join(", ")
                )
                .into());
            }
            for context_id in source_ids {
                let source = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    previous,
                    context_id,
                )
                .await?
                .ok_or_else(|| {
                    format!(
                        "active cognitive Store '{}' has no complete state for Context '{context_id}'",
                        previous.as_str()
                    )
                })?;
                let target = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    selected,
                    context_id,
                )
                .await?;
                if let Some(target) = &target {
                    if target.revision > source.revision {
                        return Err(format!(
                            "cannot switch Context '{context_id}' from '{}' revision {} to '{}' because the inactive target is unexpectedly ahead at revision {}",
                            previous.as_str(),
                            source.revision,
                            selected.as_str(),
                            target.revision
                        )
                        .into());
                    }
                    if target.revision == source.revision
                        && !cognitive_projections_equivalent(&source, target)
                    {
                        return Err(format!(
                            "cannot switch Context '{context_id}': '{}' and '{}' diverge at revision {}",
                            previous.as_str(),
                            selected.as_str(),
                            source.revision
                        )
                        .into());
                    }
                    if cognitive_projections_equivalent(&source, target) {
                        continue;
                    }
                }
                write_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    selected,
                    &source,
                )
                .await?;
                let verified = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    selected,
                    context_id,
                )
                .await?
                .ok_or_else(|| -> StoreError {
                    format!(
                        "cognitive Store migration wrote no complete target state for Context '{context_id}'"
                    )
                    .into()
                })?;
                if !cognitive_projections_equivalent(&source, &verified) {
                    return Err(format!(
                        "cognitive Store migration verification failed for Context '{context_id}'"
                    )
                    .into());
                }
                synchronized += 1;
            }
        } else {
            let context_ids = legacy_ids
                .union(&context_db_ids)
                .cloned()
                .collect::<Vec<_>>();
            for context_id in context_ids {
                let legacy = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    CognitiveStoreBackend::Legacy,
                    &context_id,
                )
                .await?;
                let native = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    CognitiveStoreBackend::ContextDb,
                    &context_id,
                )
                .await?;
                let source = select_initial_cognitive_projection(&context_id, legacy, native)?;
                let selected_projection = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    selected,
                    &context_id,
                )
                .await?;
                if selected_projection
                    .as_ref()
                    .is_some_and(|target| cognitive_projections_equivalent(&source, target))
                {
                    continue;
                }
                write_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    selected,
                    &source,
                )
                .await?;
                let verified = load_postgres_cognitive_projection(
                    &mut transaction,
                    context_db,
                    selected,
                    &context_id,
                )
                .await?
                .ok_or_else(|| -> StoreError {
                    format!(
                        "cognitive Store migration wrote no complete target state for Context '{context_id}'"
                    )
                    .into()
                })?;
                if !cognitive_projections_equivalent(&source, &verified) {
                    return Err(format!(
                        "cognitive Store migration verification failed for Context '{context_id}'"
                    )
                    .into());
                }
                synchronized += 1;
            }
        }

        sqlx::query(
            r#"INSERT INTO cognitive_store_control(singleton, active_store, updated_at)
               VALUES (1, $1, $2)
               ON CONFLICT(singleton) DO UPDATE SET
                 active_store = excluded.active_store,
                 updated_at = excluded.updated_at"#,
        )
        .bind(selected.as_str())
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(PostgresCognitiveStoreTransitionReport {
            previous,
            selected,
            synchronized,
        })
    }

    /// Explicitly imports complete legacy PostgreSQL Mind Projections into the
    /// authoritative Context AST. Each Context is locked, reproduced exactly,
    /// verified through the shared decoder and committed independently so the
    /// command is restart-safe and idempotent.
    #[cfg(feature = "context-db")]
    pub async fn migrate_legacy_mind_projections_to_context_db(
        database_url: &str,
        max_connections: u32,
    ) -> Result<PostgresContextDbLegacyMigrationReport, StoreError> {
        let store = Self::new(database_url, max_connections).await?;
        let context_db =
            crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::attach(
                store.pool.clone(),
            )
            .await?;
        let context_ids = sqlx::query_scalar::<_, String>(
            r#"SELECT context_id FROM context_heads
               UNION
               SELECT context_id FROM mind_projections
               ORDER BY context_id"#,
        )
        .fetch_all(&store.pool)
        .await?;
        let mut report = PostgresContextDbLegacyMigrationReport {
            discovered: context_ids.len(),
            imported: 0,
            already_authoritative: 0,
        };
        for context_id in context_ids {
            let mut transaction = store.pool.begin().await?;
            if context_db
                .load_projection_in_transaction(&mut transaction, &context_id)
                .await?
                .is_some()
            {
                report.already_authoritative += 1;
                transaction.commit().await?;
                continue;
            }
            let legacy = get_projection(&mut *transaction, &context_id)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Context '{context_id}' has an incomplete legacy PostgreSQL Mind Projection; refusing ContextDB migration"
                    )
                })?;
            let canonical =
                crate::context_db_runtime::canonicalize_legacy_projection(&NewMindProjection {
                    context_id: legacy.context_id.clone(),
                    revision: legacy.revision,
                    state: legacy.state.clone(),
                    state_hash: legacy.state_hash.clone(),
                    head_event_id: legacy.head_event_id.clone(),
                    recall_documents: Vec::new(),
                })?;
            let imported = context_db
                .install_projection_in_transaction(&mut transaction, &canonical, legacy.updated_at)
                .await?;
            if imported.context_id != canonical.context_id
                || imported.revision != canonical.revision
                || imported.state != canonical.state
                || imported.state_hash != canonical.state_hash
                || imported.head_event_id != canonical.head_event_id
                || imported.updated_at != legacy.updated_at
            {
                return Err(format!(
                    "Context '{context_id}' PostgreSQL ContextDB migration did not reproduce the canonicalized legacy Mind Projection"
                )
                .into());
            }
            transaction.commit().await?;
            report.imported += 1;
        }
        Ok(report)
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
        listener.listen(EVENT_NOTIFY_CHANNEL).await?;
        sqlx::query("SELECT set_config('application_name',$1,false)")
            .bind(format!("morphz-store-{schema}"))
            .execute(&mut listener)
            .await?;
        let event_change_notify = Arc::downgrade(&self.event_change_notify);
        let thread_signal_notify = Arc::downgrade(&self.thread_signal_notify);
        let edge_command_notify = Arc::downgrade(&self.edge_command_notify);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    notification = listener.try_recv() => match notification {
                        Ok(Some(notification)) => {
                            // PostgreSQL channels are database-scoped. The
                            // payload keeps independent Morphz schemas from
                            // waking and querying each other's queues.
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

    async fn ensure_schema_migrations(&self) -> Result<(), StoreError> {
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS schema_migrations (
                version TEXT PRIMARY KEY,
                applied_at TEXT NOT NULL
            )"#,
        )
        .execute(&self.pool)
        .await?;
        Ok(())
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

    async fn run_versioned_migration<F>(
        &self,
        version: &str,
        migration: F,
    ) -> Result<(), StoreError>
    where
        F: Future<Output = Result<(), StoreError>>,
    {
        if sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = $1")
            .bind(version)
            .fetch_one(&self.pool)
            .await?
            > 0
        {
            return Ok(());
        }
        migration.await?;
        sqlx::query(
            "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT(version) DO NOTHING",
        )
        .bind(version)
        .bind(now_text())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn migrate_supported_capabilities(&self) -> Result<(), StoreError> {
        // Phase 4 introduces only tables whose complete atomic semantics are
        // implemented below. Scheduler tables will be added together with
        // their Store traits, not as decorative schema.
        for statement in [
            r#"CREATE TABLE IF NOT EXISTS agents (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'active'
                    CONSTRAINT agents_status_domain
                    CHECK(status IN ('active', 'archived')),
                root_context_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )"#,
            r#"CREATE TABLE IF NOT EXISTS cognitive_contexts (
                id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL REFERENCES agents(id),
                title TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'active'
                    CONSTRAINT cognitive_contexts_status_domain
                    CHECK(status IN ('active', 'archived')),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                seed_context_id TEXT,
                seed_context_version BIGINT,
                seed_snapshot_hash TEXT,
                seed_projection TEXT,
                requested_hard_token_limit BIGINT,
                token_budget_revision BIGINT NOT NULL DEFAULT 0
                    CONSTRAINT cognitive_contexts_token_budget_revision_nonnegative
                    CHECK(token_budget_revision >= 0)
            )"#,
            r#"CREATE TABLE IF NOT EXISTS context_capability_bindings (
                context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                capability_id TEXT NOT NULL,
                enabled BOOLEAN NOT NULL,
                revision BIGINT NOT NULL CHECK(revision >= 1),
                updated_at TEXT NOT NULL,
                PRIMARY KEY(context_id, capability_id)
            )"#,
            r#"CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL REFERENCES agents(id),
                context_id TEXT NOT NULL REFERENCES cognitive_contexts(id),
                parent_session_id TEXT,
                title TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'active'
                    CONSTRAINT sessions_status_domain
                    CHECK(status IN ('active', 'archived')),
                model_alias TEXT,
                reasoning_effort TEXT,
                permission_mode TEXT
                    CONSTRAINT sessions_permission_mode_domain
                    CHECK(permission_mode IN ('request_approval', 'auto_review', 'full_access')),
                sandbox_mode TEXT
                    CONSTRAINT sessions_sandbox_mode_domain
                    CHECK(sandbox_mode IN ('workspace-write', 'danger-full-access')),
                default_target_id TEXT,
                context_sharing TEXT NOT NULL DEFAULT 'shared'
                    CONSTRAINT sessions_context_sharing_domain
                    CHECK(context_sharing IN ('shared', 'isolated')),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                last_activity_at TEXT NOT NULL,
                attention_state TEXT NOT NULL DEFAULT 'active'
                    CONSTRAINT sessions_attention_state_domain
                    CHECK(attention_state IN ('active', 'retired')),
                attention_revision BIGINT NOT NULL DEFAULT 0
                    CONSTRAINT sessions_attention_revision_nonnegative
                    CHECK(attention_revision >= 0),
                attention_reason TEXT,
                attention_changed_at TEXT,
                attention_event_id TEXT,
                mount_kind TEXT NOT NULL
                    CONSTRAINT sessions_mount_kind_domain CHECK(mount_kind IN (
                    'existing_context', 'new_blank_context',
                    'new_context_from_mind', 'delegation_projection'
                    ))
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_sessions_context_activity
               ON sessions(context_id, last_activity_at DESC, id)"#,
            r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_alias TEXT"#,
            r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reasoning_effort TEXT"#,
            r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS permission_mode TEXT"#,
            r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sandbox_mode TEXT"#,
            r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS default_target_id TEXT"#,
            r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_sharing TEXT NOT NULL DEFAULT 'shared'"#,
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
            r#"CREATE TABLE IF NOT EXISTS principal_context_encounters (
                context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
                encounter_id TEXT NOT NULL UNIQUE,
                first_event_id TEXT NOT NULL,
                first_session_id TEXT NOT NULL,
                first_seen_at TEXT NOT NULL,
                PRIMARY KEY(context_id, principal_id)
            )"#,
            r#"CREATE TABLE IF NOT EXISTS events (
                sequence BIGSERIAL PRIMARY KEY,
                id TEXT NOT NULL UNIQUE,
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
                payload JSONB NOT NULL
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_context_sequence
               ON events(context_id, sequence)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_session_sequence
               ON events(session_id, sequence)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_session_topic_sequence
               ON events(session_id, topic, sequence DESC)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_topic_sequence
               ON events(topic, sequence)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_context_topic_time
               ON events(context_id, topic, timestamp, sequence)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_context_session_topic_thread_time
               ON events(context_id, session_id, topic, thread_id, timestamp, sequence)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_events_activation_topic_sequence
               ON events(activation_id, topic, sequence)"#,
            r#"CREATE TABLE IF NOT EXISTS event_causal_projection_backfills (
                context_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                thread_id TEXT NOT NULL,
                topic TEXT NOT NULL,
                completed_at TEXT NOT NULL,
                PRIMARY KEY(context_id, session_id, thread_id, topic)
            )"#,
            r#"CREATE TABLE IF NOT EXISTS session_projections (
                event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
                context_id TEXT NOT NULL,
                session_id TEXT,
                event_sequence BIGINT NOT NULL
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_session_projections_context_session
               ON session_projections(context_id, session_id, event_id)"#,
            r#"CREATE TABLE IF NOT EXISTS schema_migrations (
                version TEXT PRIMARY KEY,
                applied_at TEXT NOT NULL
            )"#,
            r#"CREATE TABLE IF NOT EXISTS signal_outbox (
                event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL
            )"#,
            r#"CREATE TABLE IF NOT EXISTS context_heads (
                context_id TEXT PRIMARY KEY REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                revision BIGINT NOT NULL,
                projection_hash TEXT NOT NULL,
                head_event_id TEXT,
                updated_at TEXT NOT NULL
            )"#,
            r#"CREATE TABLE IF NOT EXISTS mind_projections (
                context_id TEXT PRIMARY KEY REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                revision BIGINT NOT NULL,
                state_json JSONB NOT NULL,
                state_hash TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )"#,
            r#"CREATE TABLE IF NOT EXISTS mind_snapshots (
                id TEXT PRIMARY KEY,
                context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                revision BIGINT NOT NULL,
                state_json JSONB NOT NULL,
                state_hash TEXT NOT NULL,
                head_event_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE(context_id, revision)
            )"#,
            r#"CREATE TABLE IF NOT EXISTS runtime_timers (
                id TEXT PRIMARY KEY,
                generation BIGINT NOT NULL,
                kind TEXT NOT NULL,
                owner_id TEXT NOT NULL,
                due_at TEXT NOT NULL,
                status TEXT NOT NULL,
                payload_json JSONB NOT NULL,
                claimed_by TEXT,
                claim_expires_at TEXT,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                fired_at TEXT
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_runtime_timers_due
               ON runtime_timers(status, due_at, claim_expires_at, id)"#,
            r#"CREATE TABLE IF NOT EXISTS objectives (
                id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL REFERENCES agents(id),
                context_id TEXT NOT NULL REFERENCES cognitive_contexts(id),
                coordinator_session_id TEXT NOT NULL REFERENCES sessions(id),
                delivery_session_id TEXT NOT NULL REFERENCES sessions(id),
                parent_objective_id TEXT REFERENCES objectives(id),
                source_event_id TEXT NOT NULL,
                initiating_principal_id TEXT,
                stated_objective TEXT NOT NULL,
                revision BIGINT NOT NULL,
                generation BIGINT NOT NULL DEFAULT 1 CHECK(generation >= 1),
                status TEXT NOT NULL,
                status_reason TEXT,
                wait_condition_json JSONB,
                completion_intent_json JSONB,
                active_evaluation_id TEXT,
                evaluation_lease_expires_at TEXT,
                continuation_sequence BIGINT NOT NULL DEFAULT 0,
                token_budget BIGINT,
                tokens_used BIGINT NOT NULL DEFAULT 0,
                time_used_seconds BIGINT NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_context_status_updated
               ON objectives(context_id, status, updated_at DESC)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_coordinator_status
               ON objectives(coordinator_session_id, status)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_delivery_status
               ON objectives(delivery_session_id, status)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_recovery
               ON objectives(status, evaluation_lease_expires_at, updated_at)"#,
            r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_recoverable_created
               ON objectives(created_at, id)
               WHERE status IN ('active', 'paused', 'blocked')
                  OR active_evaluation_id IS NOT NULL"#,
            r#"ALTER TABLE objectives
               ADD COLUMN IF NOT EXISTS initiating_principal_id TEXT"#,
            r#"ALTER TABLE objectives
               ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1"#,
            r#"ALTER TABLE objectives
               ADD COLUMN IF NOT EXISTS completion_intent_json JSONB"#,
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
    /// bounded previews remain a query concern rather than a storage limit.
    async fn migrate_recall_whole_document_index(&self) -> Result<(), StoreError> {
        const PAGE: i64 = 250;
        let mut tx = self.pool.begin().await?;
        let chunks_exist = sqlx::query_scalar::<_, bool>(
            "SELECT to_regclass('recall_document_chunks') IS NOT NULL",
        )
        .fetch_one(&mut *tx)
        .await?;
        let mut cursor: Option<(String, String, String)> = None;
        loop {
            let page = match &cursor {
                Some((context_id, document_kind, document_id)) => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       WHERE (context_id, document_kind, document_id) > ($1, $2, $3)
                       ORDER BY context_id, document_kind, document_id
                       LIMIT $4"#,
                )
                .bind(context_id)
                .bind(document_kind)
                .bind(document_id)
                .bind(PAGE),
                None => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       ORDER BY context_id, document_kind, document_id
                       LIMIT $1"#,
                )
                .bind(PAGE),
            }
            .fetch_all(&mut *tx)
            .await?;
            if page.is_empty() {
                break;
            }
            let first = &page[0];
            let last = &page[page.len() - 1];
            let mut legacy_by_document =
                std::collections::HashMap::<(String, String, String), Vec<String>>::new();
            if chunks_exist {
                let chunk_rows = sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text
                       FROM recall_document_chunks
                       WHERE (context_id, document_kind, document_id) >= ($1, $2, $3)
                         AND (context_id, document_kind, document_id) <= ($4, $5, $6)
                       ORDER BY context_id, document_kind, document_id, chunk_index"#,
                )
                .bind(first.get::<String, _>("context_id"))
                .bind(first.get::<String, _>("document_kind"))
                .bind(first.get::<String, _>("document_id"))
                .bind(last.get::<String, _>("context_id"))
                .bind(last.get::<String, _>("document_kind"))
                .bind(last.get::<String, _>("document_id"))
                .fetch_all(&mut *tx)
                .await?;
                for row in chunk_rows {
                    legacy_by_document
                        .entry((
                            row.get("context_id"),
                            row.get("document_kind"),
                            row.get("document_id"),
                        ))
                        .or_default()
                        .push(row.get("searchable_text"));
                }
            }
            for row in &page {
                let context_id = row.get::<String, _>("context_id");
                let document_kind = row.get::<String, _>("document_kind");
                let document_id = row.get::<String, _>("document_id");
                let stored = row.get::<String, _>("searchable_text");
                let key = (
                    context_id.clone(),
                    document_kind.clone(),
                    document_id.clone(),
                );
                let searchable_text = legacy_by_document
                    .remove(&key)
                    .filter(|chunks| !chunks.is_empty())
                    .map(|chunks| crate::memory::lexical::merge_legacy_recall_chunks(&chunks))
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
        // Historical Frame projections cannot be repaired from persisted Events alone.
        // Re-derive them from the authoritative current Mind before retiring
        // the temporary chunk table.
        let mind_rows = sqlx::query("SELECT context_id, state_json FROM mind_projections")
            .fetch_all(&mut *tx)
            .await?;
        for row in mind_rows {
            let context_id = row.get::<String, _>("context_id");
            let state = match serde_json::from_value::<crate::orchestrator::context::MindState>(
                row.get::<JsonValue, _>("state_json"),
            ) {
                Ok(state) => state,
                Err(error) => {
                    tracing::warn!(event_code = "memory.postgres.legacy_mind_projection_decode_failed", %context_id, error = %error, "Legacy Mind Projection could not be reconstructed as a cognitive frame; retaining the collapsed Recall Frame projection");
                    continue;
                }
            };
            sqlx::query(
                "DELETE FROM recall_documents WHERE context_id = $1 AND document_kind = 'frame'",
            )
            .bind(&context_id)
            .execute(&mut *tx)
            .await?;
            for document in
                crate::orchestrator::context::all_frame_recall_documents(&context_id, &state)
            {
                upsert_recall_document_in_tx(&mut tx, &document).await?;
            }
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
        let mut cursor: Option<(String, String, String)> = None;
        loop {
            let page = match &cursor {
                Some((context_id, document_kind, document_id)) => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       WHERE (context_id, document_kind, document_id) > ($1, $2, $3)
                       ORDER BY context_id, document_kind, document_id
                       LIMIT $4"#,
                )
                .bind(context_id)
                .bind(document_kind)
                .bind(document_id)
                .bind(PAGE),
                None => sqlx::query(
                    r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                       FROM recall_documents
                       ORDER BY context_id, document_kind, document_id
                       LIMIT $1"#,
                )
                .bind(PAGE),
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
        let projections = sqlx::query("SELECT state_json FROM mind_projections")
            .fetch_all(&mut *tx)
            .await?;
        for row in projections {
            let state = row.get::<JsonValue, _>("state_json");
            if let Some(retired) = state.get("retired").and_then(JsonValue::as_array) {
                for event_id in retired.iter().filter_map(JsonValue::as_str) {
                    sqlx::query("DELETE FROM session_projections WHERE event_id = $1")
                        .bind(event_id)
                        .execute(&mut *tx)
                        .await?;
                }
            }
        }
        tx.commit().await?;
        Ok(())
    }

    async fn migrate_terminal_delivery_observations(&self) -> Result<(), StoreError> {
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(r#"SELECT e.id, e.timestamp, e.actor, e.type, e.topic, e.payload
            FROM events e WHERE e.topic = 'session/io_state'
            AND e.context_id IS NOT NULL AND e.session_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM mind_projections m,
                jsonb_array_elements_text(COALESCE(m.state_json->'retired', '[]'::jsonb)) r(event_id)
                WHERE m.context_id = e.context_id AND r.event_id = e.id)"#)
            .fetch_all(&mut *tx).await?;
        for row in rows {
            let event = Event {
                id: row.get("id"),
                sequence: None,
                timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                actor: row.get("actor"),
                event_type: row.get("type"),
                topic: row.get("topic"),
                payload: serde_json::from_value(row.get("payload"))?,
            };
            project_observation_in_tx(&mut tx, &event).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn migrate_tool_call_history(&self) -> Result<(), StoreError> {
        let mut tx = self.pool.begin().await?;
        let active_tool_calls = r#"e.topic = 'chat/assistant_call'
            AND jsonb_typeof(e.payload->'tool_calls') = 'array'
            AND jsonb_array_length(e.payload->'tool_calls') > 0
            AND NOT EXISTS (
                SELECT 1
                FROM mind_projections m,
                     jsonb_array_elements_text(
                         COALESCE(m.state_json->'retired', '[]'::jsonb)
                     ) retired(event_id)
                WHERE m.context_id = e.context_id AND retired.event_id = e.id
            )"#;
        sqlx::query(&format!(
            r#"INSERT INTO session_projections
               (event_id, context_id, session_id, event_sequence)
               SELECT e.id, e.context_id, e.session_id, e.sequence
               FROM events e
               WHERE e.context_id IS NOT NULL AND e.session_id IS NOT NULL
                 AND {active_tool_calls}
               ON CONFLICT(event_id) DO NOTHING"#,
        ))
        .execute(&mut *tx)
        .await?;

        let now = now_text();
        sqlx::query(&format!(
            r#"INSERT INTO recall_projection_outbox
               (context_id, document_kind, document_id, generation, document_json,
                status, attempts, available_at, claimed_by, claim_expires_at,
                last_error, created_at, updated_at)
               SELECT e.context_id, 'event', e.id, GREATEST(e.sequence, 1),
                      jsonb_build_object('retired', FALSE),
                      'pending', 0, $1, NULL, NULL, NULL, $1, $1
               FROM events e
               WHERE e.context_id IS NOT NULL AND {active_tool_calls}
               ON CONFLICT(context_id, document_kind, document_id) DO NOTHING"#,
        ))
        .bind(&now)
        .execute(&mut *tx)
        .await?;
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
                "signal_outbox",
                "signal_outbox_status_domain",
                "status IN ('pending', 'materialized', 'discarded')",
            ),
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

async fn add_and_validate_postgres_check(
    pool: &PgPool,
    table: &str,
    constraint: &str,
    expression: &str,
) -> Result<(), StoreError> {
    add_and_validate_postgres_constraint(pool, table, constraint, &format!("CHECK ({expression})"))
        .await
}

async fn add_and_validate_postgres_foreign_key(
    pool: &PgPool,
    table: &str,
    constraint: &str,
    definition: &str,
) -> Result<(), StoreError> {
    add_and_validate_postgres_constraint(pool, table, constraint, definition).await
}

async fn add_and_validate_postgres_constraint(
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

fn provider_account_state_from_pg_row(
    row: &PgRow,
) -> Result<ProviderAccountStateRecord, StoreError> {
    Ok(ProviderAccountStateRecord {
        account_id: row.get("account_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        status: ProviderAccountStatus::parse(&row.get::<String, _>("status"))?,
        cooldown_until: row
            .get::<Option<String>, _>("cooldown_until")
            .map(|value| parse_time(&value))
            .transpose()?,
        last_error_kind: row.get("last_error_kind"),
        last_used_at: row
            .get::<Option<String>, _>("last_used_at")
            .map(|value| parse_time(&value))
            .transpose()?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
    })
}

fn provider_route_account_state_from_pg_row(
    row: &PgRow,
) -> Result<ProviderRouteAccountStateRecord, StoreError> {
    Ok(ProviderRouteAccountStateRecord {
        route_id: row.get("route_id"),
        account_id: row.get("account_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        status: ProviderAccountStatus::parse(&row.get::<String, _>("status"))?,
        cooldown_until: row
            .get::<Option<String>, _>("cooldown_until")
            .map(|value| parse_time(&value))
            .transpose()?,
        last_error_kind: row.get("last_error_kind"),
        last_used_at: row
            .get::<Option<String>, _>("last_used_at")
            .map(|value| parse_time(&value))
            .transpose()?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
    })
}

fn provider_account_affinity_from_pg_row(
    row: &PgRow,
) -> Result<ProviderAccountAffinityRecord, StoreError> {
    Ok(ProviderAccountAffinityRecord {
        route_id: row.get("route_id"),
        scope_key: row.get("scope_key"),
        account_id: row.get("account_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
    })
}

fn provider_refresh_lease_from_pg_row(
    row: &PgRow,
) -> Result<ProviderRefreshLeaseRecord, StoreError> {
    Ok(ProviderRefreshLeaseRecord {
        account_id: row.get("account_id"),
        generation: u64::try_from(row.get::<i64, _>("generation"))?,
        owner_id: row.get("owner_id"),
        lease_expires_at: parse_time(&row.get::<String, _>("lease_expires_at"))?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
    })
}

fn provider_model_catalog_from_pg_row(
    row: &PgRow,
) -> Result<ProviderModelCatalogRecord, StoreError> {
    Ok(ProviderModelCatalogRecord {
        provider_instance_id: row.get("provider_instance_id"),
        auth_account_id: row.get("auth_account_id"),
        physical_model: row.get("physical_model"),
        adapter_id: row.get("adapter_id"),
        adapter_version: row.get("adapter_version"),
        protocol: row.get("protocol"),
        source: row.get("source"),
        observed_at: parse_time(&row.get::<String, _>("observed_at"))?,
    })
}

#[async_trait::async_trait]
impl ProviderModelCatalogStore for PostgresStore {
    async fn replace_provider_model_catalog(
        &self,
        provider_instance_id: &str,
        auth_account_id: &str,
        adapter_id: &str,
        adapter_version: &str,
        protocol: &str,
        source: &str,
        physical_models: &[String],
        observed_at: DateTime<Utc>,
    ) -> Result<Vec<ProviderModelCatalogRecord>, StoreError> {
        if provider_instance_id.trim().is_empty() || auth_account_id.trim().is_empty() {
            return Err("Provider Instance 与 Auth Account ID 不能为空".into());
        }
        let mut models = physical_models
            .iter()
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty())
            .collect::<Vec<_>>();
        models.sort();
        models.dedup();
        let observed_at = observed_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "DELETE FROM provider_model_catalog WHERE provider_instance_id = $1 AND auth_account_id = $2",
        )
        .bind(provider_instance_id)
        .bind(auth_account_id)
        .execute(&mut *tx)
        .await?;
        for model in &models {
            sqlx::query(
                r#"INSERT INTO provider_model_catalog
                   (provider_instance_id, auth_account_id, physical_model, adapter_id,
                    adapter_version, protocol, source, observed_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"#,
            )
            .bind(provider_instance_id)
            .bind(auth_account_id)
            .bind(model)
            .bind(adapter_id)
            .bind(adapter_version)
            .bind(protocol)
            .bind(source)
            .bind(&observed_at)
            .execute(&mut *tx)
            .await?;
        }
        let rows = sqlx::query(
            r#"SELECT * FROM provider_model_catalog
               WHERE provider_instance_id = $1 AND auth_account_id = $2
               ORDER BY physical_model"#,
        )
        .bind(provider_instance_id)
        .bind(auth_account_id)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        rows.iter()
            .map(provider_model_catalog_from_pg_row)
            .collect()
    }

    async fn list_provider_model_catalog(
        &self,
    ) -> Result<Vec<ProviderModelCatalogRecord>, StoreError> {
        let rows = sqlx::query(
            r#"SELECT * FROM provider_model_catalog
               ORDER BY provider_instance_id, auth_account_id, physical_model"#,
        )
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(provider_model_catalog_from_pg_row)
            .collect()
    }
}

#[async_trait::async_trait]
impl ProviderAccountStateStore for PostgresStore {
    async fn get_provider_account_state(
        &self,
        account_id: &str,
    ) -> Result<Option<ProviderAccountStateRecord>, StoreError> {
        let row = sqlx::query("SELECT * FROM provider_account_states WHERE account_id = $1")
            .bind(account_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref()
            .map(provider_account_state_from_pg_row)
            .transpose()
    }

    async fn put_provider_account_state(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        status: ProviderAccountStatus,
        cooldown_until: Option<DateTime<Utc>>,
        last_error_kind: Option<&str>,
        mark_used: bool,
    ) -> Result<ProviderAccountStateRecord, StoreError> {
        if account_id.trim().is_empty() {
            return Err("Provider Account ID 不能为空".into());
        }
        let mut tx = self.pool.begin().await?;
        let current = sqlx::query(
            "SELECT revision FROM provider_account_states WHERE account_id = $1 FOR UPDATE",
        )
        .bind(account_id)
        .fetch_optional(&mut *tx)
        .await?;
        let current_revision = current
            .as_ref()
            .map(|row| u64::try_from(row.get::<i64, _>("revision")))
            .transpose()?;
        if expected_revision.is_some() && expected_revision != current_revision {
            return Err(format!(
                "Provider Account '{account_id}' revision 冲突：期望 {:?}，当前 {:?}",
                expected_revision, current_revision
            )
            .into());
        }
        let next_revision = current_revision.unwrap_or_default().saturating_add(1);
        let now = now_text();
        let cooldown =
            cooldown_until.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let row = sqlx::query(
            r#"INSERT INTO provider_account_states
               (account_id, revision, status, cooldown_until, last_error_kind, last_used_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $6)
               ON CONFLICT(account_id) DO UPDATE SET
                 revision = EXCLUDED.revision,
                 status = EXCLUDED.status,
                 cooldown_until = EXCLUDED.cooldown_until,
                 last_error_kind = EXCLUDED.last_error_kind,
                 last_used_at = CASE WHEN $7 THEN EXCLUDED.last_used_at ELSE provider_account_states.last_used_at END,
                 updated_at = EXCLUDED.updated_at
               RETURNING *"#,
        )
        .bind(account_id)
        .bind(i64::try_from(next_revision)?)
        .bind(status.as_str())
        .bind(cooldown)
        .bind(last_error_kind)
        .bind(now)
        .bind(mark_used)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        provider_account_state_from_pg_row(&row)
    }

    async fn compare_and_set_provider_account_state(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        status: ProviderAccountStatus,
        cooldown_until: Option<DateTime<Utc>>,
        last_error_kind: Option<&str>,
        mark_used: bool,
    ) -> Result<ProviderAccountStateRecord, StoreError> {
        if account_id.trim().is_empty() {
            return Err("Provider Account ID 不能为空".into());
        }
        let now = now_text();
        let cooldown =
            cooldown_until.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let row = if let Some(expected_revision) = expected_revision {
            sqlx::query(
                r#"UPDATE provider_account_states SET
                     revision = revision + 1,
                     status = $1,
                     cooldown_until = $2,
                     last_error_kind = $3,
                     last_used_at = CASE WHEN $4 THEN $5 ELSE last_used_at END,
                     updated_at = $5
                   WHERE account_id = $6 AND revision = $7
                   RETURNING *"#,
            )
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind)
            .bind(mark_used)
            .bind(&now)
            .bind(account_id)
            .bind(i64::try_from(expected_revision)?)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query(
                r#"INSERT INTO provider_account_states
                   (account_id, revision, status, cooldown_until, last_error_kind, last_used_at, updated_at)
                   VALUES ($1, 1, $2, $3, $4, $5, $5)
                   ON CONFLICT(account_id) DO NOTHING
                   RETURNING *"#,
            )
            .bind(account_id)
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind)
            .bind(&now)
            .fetch_optional(&self.pool)
            .await?
        };
        let Some(row) = row else {
            return Err(format!(
                "Provider Account '{account_id}' revision 冲突：期望 {:?}",
                expected_revision
            )
            .into());
        };
        provider_account_state_from_pg_row(&row)
    }

    async fn get_provider_route_account_state(
        &self,
        route_id: &str,
        account_id: &str,
    ) -> Result<Option<ProviderRouteAccountStateRecord>, StoreError> {
        let row = sqlx::query(
            "SELECT * FROM provider_route_account_states WHERE route_id = $1 AND account_id = $2",
        )
        .bind(route_id)
        .bind(account_id)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref()
            .map(provider_route_account_state_from_pg_row)
            .transpose()
    }

    async fn compare_and_set_provider_route_account_state(
        &self,
        route_id: &str,
        account_id: &str,
        mutation: ProviderAccountStateMutation,
    ) -> Result<ProviderRouteAccountStateRecord, StoreError> {
        if route_id.trim().is_empty() || account_id.trim().is_empty() {
            return Err("Model Route 与 Provider Account ID 不能为空".into());
        }
        let ProviderAccountStateMutation {
            expected_revision,
            status,
            cooldown_until,
            last_error_kind,
            mark_used,
        } = mutation;
        let now = now_text();
        let cooldown =
            cooldown_until.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let row = if let Some(expected_revision) = expected_revision {
            sqlx::query(
                r#"UPDATE provider_route_account_states SET
                     revision = revision + 1,
                     status = $1, cooldown_until = $2, last_error_kind = $3,
                     last_used_at = CASE WHEN $4 THEN $5 ELSE last_used_at END,
                     updated_at = $5
                   WHERE route_id = $6 AND account_id = $7 AND revision = $8
                   RETURNING *"#,
            )
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind.as_deref())
            .bind(mark_used)
            .bind(&now)
            .bind(route_id)
            .bind(account_id)
            .bind(i64::try_from(expected_revision)?)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query(
                r#"INSERT INTO provider_route_account_states
                   (route_id, account_id, revision, status, cooldown_until,
                    last_error_kind, last_used_at, updated_at)
                   VALUES ($1, $2, 1, $3, $4, $5, $6, $6)
                   ON CONFLICT(route_id, account_id) DO NOTHING
                   RETURNING *"#,
            )
            .bind(route_id)
            .bind(account_id)
            .bind(status.as_str())
            .bind(cooldown)
            .bind(last_error_kind.as_deref())
            .bind(&now)
            .fetch_optional(&self.pool)
            .await?
        };
        let Some(row) = row else {
            return Err(format!(
                "Model Route '{route_id}' 的 Provider Account '{account_id}' revision 冲突：期望 {:?}",
                expected_revision
            )
            .into());
        };
        provider_route_account_state_from_pg_row(&row)
    }

    async fn delete_provider_account_records(&self, account_id: &str) -> Result<bool, StoreError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM provider_route_account_states WHERE account_id = $1")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM provider_account_affinities WHERE account_id = $1")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM provider_refresh_leases WHERE account_id = $1")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM provider_model_catalog WHERE auth_account_id = $1")
            .bind(account_id)
            .execute(&mut *tx)
            .await?;
        let deleted = sqlx::query("DELETE FROM provider_account_states WHERE account_id = $1")
            .bind(account_id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            > 0;
        tx.commit().await?;
        Ok(deleted)
    }

    async fn get_provider_account_affinity(
        &self,
        route_id: &str,
        scope_key: &str,
    ) -> Result<Option<ProviderAccountAffinityRecord>, StoreError> {
        let row = sqlx::query(
            "SELECT * FROM provider_account_affinities WHERE route_id = $1 AND scope_key = $2",
        )
        .bind(route_id)
        .bind(scope_key)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref()
            .map(provider_account_affinity_from_pg_row)
            .transpose()
    }

    async fn put_provider_account_affinity(
        &self,
        route_id: &str,
        scope_key: &str,
        account_id: &str,
    ) -> Result<ProviderAccountAffinityRecord, StoreError> {
        let row = sqlx::query(
            r#"INSERT INTO provider_account_affinities
               (route_id, scope_key, account_id, revision, updated_at)
               VALUES ($1, $2, $3, 1, $4)
               ON CONFLICT(route_id, scope_key) DO UPDATE SET
                 account_id = EXCLUDED.account_id,
                 revision = provider_account_affinities.revision + 1,
                 updated_at = EXCLUDED.updated_at
               RETURNING *"#,
        )
        .bind(route_id)
        .bind(scope_key)
        .bind(account_id)
        .bind(now_text())
        .fetch_one(&self.pool)
        .await?;
        provider_account_affinity_from_pg_row(&row)
    }

    async fn claim_provider_refresh_lease(
        &self,
        account_id: &str,
        owner_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<Option<ProviderRefreshLeaseRecord>, StoreError> {
        let now = Utc::now();
        if lease_expires_at <= now {
            return Err("Provider Refresh lease 必须在未来".into());
        }
        let mut tx = self.pool.begin().await?;
        let current =
            sqlx::query("SELECT * FROM provider_refresh_leases WHERE account_id = $1 FOR UPDATE")
                .bind(account_id)
                .fetch_optional(&mut *tx)
                .await?;
        if let Some(row) = &current {
            let existing = provider_refresh_lease_from_pg_row(row)?;
            if existing.lease_expires_at > now && existing.owner_id != owner_id {
                return Ok(None);
            }
        }
        let generation = current
            .as_ref()
            .map(|row| u64::try_from(row.get::<i64, _>("generation")))
            .transpose()?
            .unwrap_or_default()
            .saturating_add(1);
        let row = sqlx::query(
            r#"INSERT INTO provider_refresh_leases
               (account_id, generation, owner_id, lease_expires_at, updated_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT(account_id) DO UPDATE SET
                 generation = EXCLUDED.generation,
                 owner_id = EXCLUDED.owner_id,
                 lease_expires_at = EXCLUDED.lease_expires_at,
                 updated_at = EXCLUDED.updated_at
               RETURNING *"#,
        )
        .bind(account_id)
        .bind(i64::try_from(generation)?)
        .bind(owner_id)
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(now_text())
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some(provider_refresh_lease_from_pg_row(&row)?))
    }

    async fn release_provider_refresh_lease(
        &self,
        account_id: &str,
        generation: u64,
        owner_id: &str,
    ) -> Result<bool, StoreError> {
        let result = sqlx::query(
            "DELETE FROM provider_refresh_leases WHERE account_id = $1 AND generation = $2 AND owner_id = $3",
        )
        .bind(account_id)
        .bind(i64::try_from(generation)?)
        .bind(owner_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}

fn parse_work_assignment_status(value: &str) -> Result<WorkAssignmentStatus, StoreError> {
    Ok(match value {
        "queued" => WorkAssignmentStatus::Queued,
        "running" => WorkAssignmentStatus::Running,
        "succeeded" => WorkAssignmentStatus::Succeeded,
        "failed" => WorkAssignmentStatus::Failed,
        "cancelled" => WorkAssignmentStatus::Cancelled,
        "interrupted" => WorkAssignmentStatus::Interrupted,
        other => return Err(format!("unknown Work Assignment status: {other}").into()),
    })
}

fn work_assignment_from_pg_row(row: &PgRow) -> Result<WorkAssignmentRecord, StoreError> {
    Ok(WorkAssignmentRecord {
        id: row.get("id"),
        kind: row.get("kind"),
        external_id: row.get("external_id"),
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        session_id: row.get("session_id"),
        role: row.get("role"),
        request_id: row.get("request_id"),
        objective_id: row.get("objective_id"),
        counterparty_id: row.get("counterparty_id"),
        summary: row.get("summary"),
        input: serde_json::from_str(&row.get::<String, _>("input_json"))?,
        output: row
            .get::<Option<String>, _>("output_json")
            .map(|value| serde_json::from_str(&value))
            .transpose()?,
        status: parse_work_assignment_status(&row.get::<String, _>("status"))?,
        status_reason: row.get("status_reason"),
        lease_expires_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("lease_expires_at"))?
            .with_timezone(&Utc),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        created_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("created_at"))?
            .with_timezone(&Utc),
        updated_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("updated_at"))?
            .with_timezone(&Utc),
    })
}

#[async_trait::async_trait]
impl WorkAssignmentStore for PostgresStore {
    async fn create_work_assignment(
        &self,
        assignment: NewWorkAssignment,
    ) -> Result<WorkAssignmentCreateResult, StoreError> {
        for (field, value) in [
            ("id", assignment.id.as_str()),
            ("kind", assignment.kind.as_str()),
            ("external_id", assignment.external_id.as_str()),
            ("agent_id", assignment.agent_id.as_str()),
            ("context_id", assignment.context_id.as_str()),
            ("session_id", assignment.session_id.as_str()),
            ("role", assignment.role.as_str()),
            ("summary", assignment.summary.as_str()),
        ] {
            if value.trim().is_empty() {
                return Err(format!("Work Assignment {field} must not be empty").into());
            }
        }
        let now = now_text();
        let input_json = serde_json::to_string(&assignment.input)?;
        let created = sqlx::query(
            r#"INSERT INTO work_assignments
               (id, kind, external_id, agent_id, context_id, session_id, role,
                request_id, objective_id, counterparty_id, summary, input_json,
                output_json, status, status_reason, lease_expires_at, revision, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                       NULL, $13, NULL, $14, 1, $15, $15)
               ON CONFLICT(id) DO NOTHING"#,
        )
        .bind(&assignment.id)
        .bind(&assignment.kind)
        .bind(&assignment.external_id)
        .bind(&assignment.agent_id)
        .bind(&assignment.context_id)
        .bind(&assignment.session_id)
        .bind(&assignment.role)
        .bind(&assignment.request_id)
        .bind(&assignment.objective_id)
        .bind(&assignment.counterparty_id)
        .bind(&assignment.summary)
        .bind(&input_json)
        .bind(assignment.status.as_str())
        .bind(
            assignment
                .lease_expires_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .bind(&now)
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1;
        let record = self
            .get_work_assignment(&assignment.id)
            .await?
            .ok_or("Work Assignment insert did not produce a record")?;
        let same_contract = record.kind == assignment.kind
            && record.external_id == assignment.external_id
            && record.agent_id == assignment.agent_id
            && record.context_id == assignment.context_id
            && record.session_id == assignment.session_id
            && record.role == assignment.role
            && record.request_id == assignment.request_id
            && record.objective_id == assignment.objective_id
            && record.counterparty_id == assignment.counterparty_id
            && record.summary == assignment.summary
            && record.input == assignment.input;
        if !same_contract {
            return Err(format!(
                "Work Assignment identity '{}' is occupied by a different contract",
                assignment.id
            )
            .into());
        }
        Ok(WorkAssignmentCreateResult { record, created })
    }

    async fn get_work_assignment(
        &self,
        id: &str,
    ) -> Result<Option<WorkAssignmentRecord>, StoreError> {
        let row = sqlx::query("SELECT * FROM work_assignments WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(work_assignment_from_pg_row).transpose()
    }

    async fn list_context_work_assignments(
        &self,
        context_id: &str,
        kind: Option<&str>,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<WorkAssignmentRecord>, StoreError> {
        let mut builder: QueryBuilder<'_, Postgres> =
            QueryBuilder::new("SELECT * FROM work_assignments WHERE context_id = ");
        builder.push_bind(context_id);
        if let Some(kind) = kind {
            builder.push(" AND kind = ");
            builder.push_bind(kind);
        }
        if !include_terminal {
            builder.push(" AND status IN ('queued', 'running')");
        }
        builder.push(" ORDER BY updated_at DESC, id LIMIT ");
        builder.push_bind(i64::try_from(limit.max(1))?);
        let rows = builder.build().fetch_all(&self.pool).await?;
        rows.iter().map(work_assignment_from_pg_row).collect()
    }

    async fn list_agent_work_assignments(
        &self,
        agent_id: &str,
        kind: Option<&str>,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<WorkAssignmentRecord>, StoreError> {
        let mut builder: QueryBuilder<'_, Postgres> =
            QueryBuilder::new("SELECT * FROM work_assignments WHERE agent_id = ");
        builder.push_bind(agent_id);
        if let Some(kind) = kind {
            builder.push(" AND kind = ");
            builder.push_bind(kind);
        }
        if !include_terminal {
            builder.push(" AND status IN ('queued', 'running')");
        }
        builder.push(" ORDER BY updated_at DESC, id LIMIT ");
        builder.push_bind(i64::try_from(limit.max(1))?);
        let rows = builder.build().fetch_all(&self.pool).await?;
        rows.iter().map(work_assignment_from_pg_row).collect()
    }

    async fn update_work_assignment(
        &self,
        id: &str,
        mutation: WorkAssignmentMutation,
    ) -> Result<WorkAssignmentMutationResult, StoreError> {
        let output_json = mutation
            .output
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let row = sqlx::query(
            r#"UPDATE work_assignments SET
                 status = $1, output_json = COALESCE($2, output_json), status_reason = $3,
                 revision = revision + 1, updated_at = $4
               WHERE id = $5 AND revision = $6 AND status IN ('queued', 'running')
               RETURNING *"#,
        )
        .bind(mutation.status.as_str())
        .bind(output_json)
        .bind(&mutation.status_reason)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(mutation.expected_revision)?)
        .fetch_optional(&self.pool)
        .await?;
        if let Some(row) = row {
            return Ok(WorkAssignmentMutationResult::Updated(
                work_assignment_from_pg_row(&row)?,
            ));
        }
        Ok(match self.get_work_assignment(id).await? {
            Some(current) => WorkAssignmentMutationResult::Conflict(current),
            None => WorkAssignmentMutationResult::NotFound,
        })
    }
}

fn postgres_snapshot_component<T>(row: &PgRow, column: &str) -> Result<T, StoreError>
where
    T: serde::de::DeserializeOwned,
{
    Ok(serde_json::from_value(row.get::<JsonValue, _>(column))?)
}

#[async_trait::async_trait]
impl ContextRuntimeSnapshotStore for PostgresStore {
    fn storage_backend_name(&self) -> &'static str {
        "postgres"
    }

    async fn read_context_runtime_directory_snapshot(
        &self,
        request: &ContextRuntimeDirectoryRequest,
    ) -> Result<Option<ContextRuntimeDirectorySnapshot>, StoreError> {
        let request = request.clone().normalized();
        let context_id = request.context_id.as_str();
        let active_session_id = request.active_session_id.as_str();
        let active_after = request.active_after.to_rfc3339();
        let max_full_sessions = i64::try_from(request.max_full_sessions)?;
        let max_metadata_sessions = i64::try_from(request.max_metadata_sessions)?;
        let principal_ids = request.session_filter.principal_ids.clone();
        let known_context_state_revision = request
            .known_context_state_revision
            .map(i64::try_from)
            .transpose()?;
        // PostgreSQL gives one MVCC snapshot to the complete statement. Every
        // aggregate therefore describes one real directory state without a
        // client-driven BEGIN + seven sequential protocol round trips.
        let directory_sql_prefix = r#"WITH
               scoped_sessions AS NOT MATERIALIZED (
                 SELECT s.*
                 FROM sessions s
                 WHERE s.context_id = $1
                   AND (
                     $6::text[] IS NULL
                     OR EXISTS (
                       SELECT 1
                       FROM session_principal_bindings visible_binding
                       WHERE visible_binding.session_id = s.id
                         AND visible_binding.unbound_at IS NULL
                         AND visible_binding.principal_id = ANY($6::text[])
                     )
                   )
               ),
               active_policy AS (
                 SELECT COALESCE(
                   bool_or(context_sharing = 'isolated') FILTER (WHERE id = $2),
                   FALSE
                 ) AS current_is_isolated
                 FROM scoped_sessions WHERE id = $2
               ),
               classified_sessions AS NOT MATERIALIZED (
                 SELECT s.id,s.status,s.context_sharing,s.last_activity_at,s.directory_priority,
                   CASE
                     WHEN s.id = $2 THEN NULL
                     WHEN policy.current_is_isolated OR s.context_sharing = 'isolated'
                       THEN 'isolated'
                     WHEN s.status = 'archived' THEN 'archived'
                     WHEN s.attention_state = 'retired' THEN 'retired'
                     WHEN s.last_activity_at < $3 THEN 'outside_window'
                     ELSE NULL
                   END AS exclusion_reason
                 FROM scoped_sessions s
                 CROSS JOIN active_policy policy
               ),
               full_other_ids AS MATERIALIZED (
                 SELECT id,last_activity_at FROM classified_sessions
                 WHERE exclusion_reason IS NULL AND id <> $2
                 ORDER BY last_activity_at DESC,id LIMIT $4
               ),
               full_session_ids AS MATERIALIZED (
                 SELECT id FROM (
                   SELECT id,last_activity_at,0 AS selection_order FROM classified_sessions WHERE id=$2 AND exclusion_reason IS NULL
                   UNION ALL
                   SELECT id,last_activity_at,1 AS selection_order FROM full_other_ids
                 ) full_page ORDER BY selection_order,last_activity_at DESC,id LIMIT $4
               ),
               metadata_candidate_ids AS NOT MATERIALIZED (
                 SELECT s.id, s.last_activity_at,s.directory_priority
                 FROM classified_sessions s
                 CROSS JOIN active_policy policy
                 WHERE s.directory_priority < 4 AND NOT EXISTS (
                         SELECT 1 FROM full_session_ids selected_full
                         WHERE selected_full.id = s.id
                       )
                   AND NOT (
                     s.id <> $2
                     AND (policy.current_is_isolated OR s.context_sharing = 'isolated')
                   )
                   AND (
                     EXISTS (
                       SELECT 1 FROM thread_activations activation
                       WHERE activation.session_id = s.id
                         AND activation.status IN ('queued', 'running')
                     )
                     OR EXISTS (
                       SELECT 1 FROM objectives objective
                       WHERE objective.context_id = $1
                         AND objective.coordinator_session_id = s.id
                         AND objective.status IN ('active', 'paused', 'blocked')
                     )
                   )
               ),
               metadata_session_ids AS MATERIALIZED (
                 SELECT id FROM (
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=0 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_0
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=1 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_1
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=2 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_2
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=3 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_3
                 ) metadata_heads ORDER BY last_activity_at DESC,id LIMIT $5
               ),
               selected_session_ids AS MATERIALIZED (
                 SELECT id, 0::smallint AS projection_order FROM full_session_ids
                 UNION ALL
                 SELECT id, 1::smallint AS projection_order FROM metadata_session_ids
               ),
               session_selection_counts AS (
                 SELECT
                   COUNT(*) FILTER (WHERE exclusion_reason = 'archived') AS archived,
                   COUNT(*) FILTER (WHERE exclusion_reason = 'retired') AS retired,
                   COUNT(*) FILTER (WHERE exclusion_reason = 'isolated') AS isolated,
                   COUNT(*) FILTER (WHERE exclusion_reason = 'outside_window') AS outside_window,
                   GREATEST(
                     COUNT(*) FILTER (WHERE exclusion_reason IS NULL) - $4,
                     0
                   ) AS over_count,
                   GREATEST(
                     (SELECT COUNT(*) FROM metadata_candidate_ids) - $5,
                     0
                   ) AS metadata_over_count
                 FROM classified_sessions
               )
               SELECT
                 to_jsonb(c) AS context_json,
                 COALESCE(
                   (SELECT to_jsonb(clock)
                    FROM context_cognitive_clocks clock
                    WHERE clock.context_id = c.id),
                   jsonb_build_object(
                     'context_id', c.id, 'tick', 0,
                     'last_signal_batch_id', NULL, 'revision', 0
                   )
                 ) AS cognitive_clock_json,
"#;
        let legacy_mind_columns = r#"
                 COALESCE(
                   (SELECT CASE WHEN projection.revision = $7
                      THEN 'null'::jsonb
                      ELSE (to_jsonb(projection) - 'state_json')
                             || jsonb_build_object(
                                  'state', projection.state_json,
                                  'head_event_id', head.head_event_id
                                ) END
                    FROM mind_projections projection
                    JOIN context_heads head ON head.context_id = projection.context_id
                    WHERE projection.context_id = c.id
                      AND projection.revision = head.revision
                      AND projection.state_hash = head.projection_hash),
                   'null'::jsonb
                 ) AS mind_json,
                 (SELECT context_id FROM context_heads WHERE context_id = c.id)
                   AS mind_head_context_id,
                 (SELECT revision FROM context_heads WHERE context_id = c.id)
                   AS mind_head_revision,
                 (SELECT projection.updated_at
                    FROM mind_projections projection
                    JOIN context_heads head ON head.context_id = projection.context_id
                   WHERE projection.context_id = c.id
                     AND projection.revision = head.revision
                     AND projection.state_hash = head.projection_hash)
                   AS mind_head_updated_at,
                 (SELECT projection_hash FROM context_heads WHERE context_id = c.id)
                   AS mind_head_hash,
                 (SELECT head_event_id FROM context_heads WHERE context_id = c.id)
                   AS mind_head_event_id,
                 (SELECT revision FROM mind_projections WHERE context_id = c.id)
                   AS mind_projection_revision,
                 (SELECT state_hash FROM mind_projections WHERE context_id = c.id)
                   AS mind_projection_hash,
"#;
        let context_db_mind_columns = r#"
                 COALESCE(
                   (SELECT CASE WHEN runtime_head.revision = $7
                    THEN 'null'::jsonb
                    ELSE jsonb_build_object(
                      'context_id', context_db.context_id,
                      'revision', context_db.revision,
                      'root_node_id', context_db.root_node_id,
                      'root_hash', context_db.root_hash,
                      'nodes', COALESCE(
                        (SELECT jsonb_agg(
                           jsonb_build_object(
                             'node_id', node.node_id,
                             'parent_id', node.parent_id,
                             'order_key', node.order_key,
                             'owner_domain', node.owner_domain,
                             'node_revision', node.node_revision,
                             'body_sexpr', node.body_sexpr,
                             'content_hash', node.content_hash,
                             'subtree_hash', node.subtree_hash
                           ) ORDER BY node.parent_id, node.order_key, node.node_id
                         )
                         FROM experimental_contextdb_nodes node
                         WHERE node.context_id = context_db.context_id),
                        '[]'::jsonb
                      )
                    ) END
                    FROM experimental_contextdb_contexts context_db
                    JOIN experimental_contextdb_runtime_heads runtime_head
                      ON runtime_head.context_id = context_db.context_id
                    WHERE context_db.context_id = c.id
                      AND context_db.schema_version = 1),
                   'null'::jsonb
                 ) AS context_db_mind_json,
                 (SELECT context_id FROM experimental_contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_context_id,
                 (SELECT revision FROM experimental_contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_revision,
                 (SELECT updated_at FROM experimental_contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_updated_at,
                 (SELECT state_hash FROM experimental_contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_hash,
                 (SELECT head_event_id FROM experimental_contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_event_id,
"#;
        let directory_sql_suffix = r#"
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(s)
                                     ORDER BY selected.projection_order,
                                              s.last_activity_at DESC, s.id)
                    FROM selected_session_ids selected
                    JOIN scoped_sessions s ON s.id = selected.id),
                   '[]'::jsonb
                 ) AS sessions_json,
                 (SELECT jsonb_build_object(
                    'archived', archived,
                    'retired', retired,
                    'isolated', isolated,
                    'outside_window', outside_window,
                    'over_count', over_count,
                    'metadata_over_count', metadata_over_count
                  ) FROM session_selection_counts) AS session_exclusions_json,
                 COALESCE(
                   (SELECT jsonb_agg(
                      (to_jsonb(o) - 'wait_condition_json' - 'completion_intent_json')
                      || jsonb_build_object(
                           'wait_condition', o.wait_condition_json,
                           'completion_intent', o.completion_intent_json
                         )
                      ORDER BY o.updated_at DESC, o.id
                    )
                    FROM objectives o
                    WHERE o.context_id = c.id
                      AND o.status IN ('active', 'paused', 'blocked')
                      AND (
                        $6::text[] IS NULL
                        OR EXISTS (
                          SELECT 1 FROM selected_session_ids selected
                          WHERE selected.id = o.coordinator_session_id
                             OR selected.id = o.delivery_session_id
                        )
                      )),
                   '[]'::jsonb
                 ) AS objectives_json,
                 COALESCE(
                   (SELECT jsonb_agg(item ORDER BY updated_at DESC, id)
                    FROM (
                      SELECT w.id, w.updated_at,
                        (to_jsonb(w) - 'input_json' - 'output_json')
                        || jsonb_build_object(
                             'input', w.input_json::jsonb,
                             'output', CASE WHEN w.output_json IS NULL
                               THEN NULL ELSE w.output_json::jsonb END
                           ) AS item
                      FROM work_assignments w
                      WHERE w.context_id = c.id
                        AND w.status IN ('queued', 'running')
                        AND (
                          $6::text[] IS NULL
                          OR EXISTS (
                            SELECT 1 FROM selected_session_ids selected
                            WHERE selected.id = w.session_id
                          )
                        )
                      ORDER BY w.updated_at DESC, w.id
                      LIMIT 32
                    ) bounded_assignments),
                   '[]'::jsonb
                 ) AS work_assignments_json,
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(binding) ORDER BY binding.capability_id)
                    FROM context_capability_bindings binding
                    WHERE binding.context_id = c.id),
                   '[]'::jsonb
                 ) AS capability_bindings_json,
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(activation)
                                     ORDER BY activation.created_at, activation.id)
                    FROM thread_activations activation
                    WHERE activation.context_id = c.id
                      AND activation.status IN ('queued', 'running')
                      AND (
                        $6::text[] IS NULL
                        OR EXISTS (
                          SELECT 1 FROM selected_session_ids selected
                          WHERE selected.id = activation.session_id
                        )
                      )),
                   '[]'::jsonb
                 ) AS active_activations_json,
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(binding)
                                     ORDER BY binding.session_id, binding.principal_id)
                    FROM session_principal_bindings binding
                    JOIN selected_session_ids selected ON selected.id = binding.session_id
                    WHERE binding.unbound_at IS NULL),
                   '[]'::jsonb
               ) AS principal_bindings_json
               FROM cognitive_contexts c
               WHERE c.id = $1"#;
        #[cfg(feature = "context-db")]
        let use_context_db = self.context_db.is_some();
        #[cfg(not(feature = "context-db"))]
        let use_context_db = false;
        static LEGACY_DIRECTORY_SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        static CONTEXT_DB_DIRECTORY_SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        let (directory_sql_cache, mind_columns) = if use_context_db {
            (&CONTEXT_DB_DIRECTORY_SQL, context_db_mind_columns)
        } else {
            (&LEGACY_DIRECTORY_SQL, legacy_mind_columns)
        };
        let directory_sql = directory_sql_cache
            .get_or_init(|| [directory_sql_prefix, mind_columns, directory_sql_suffix].concat());
        let row = sqlx::query(directory_sql.as_str())
            .bind(context_id)
            .bind(active_session_id)
            .bind(active_after)
            .bind(max_full_sessions)
            .bind(max_metadata_sessions)
            .bind(principal_ids)
            .bind(known_context_state_revision)
            .fetch_optional(&self.pool)
            .await?;

        let Some(row) = row else {
            return Ok(None);
        };
        #[cfg(feature = "context-db")]
        let read_legacy_mind = !use_context_db;
        #[cfg(not(feature = "context-db"))]
        let read_legacy_mind = true;
        let head_revision = row.get::<Option<i64>, _>("mind_head_revision");
        let context_state_head = match head_revision {
            Some(revision) => Some(ContextStateHead {
                context_id: row
                    .get::<Option<String>, _>("mind_head_context_id")
                    .ok_or("Context state head 缺少 context_id")?,
                revision: u64::try_from(revision)?,
                state_hash: row
                    .get::<Option<String>, _>("mind_head_hash")
                    .ok_or("Context state head 缺少 state_hash")?,
                head_event_id: row.get("mind_head_event_id"),
                updated_at: parse_time(
                    &row.get::<Option<String>, _>("mind_head_updated_at")
                        .ok_or("Context state head 缺少 updated_at")?,
                )?,
            }),
            None => None,
        };
        let legacy_mind = if read_legacy_mind {
            let projection_revision = row.get::<Option<i64>, _>("mind_projection_revision");
            match (head_revision, projection_revision) {
                (None, None) => None,
                (Some(head_revision), Some(projection_revision)) => {
                    let head_hash = row
                        .get::<Option<String>, _>("mind_head_hash")
                        .ok_or("Context Head 缺少 projection_hash")?;
                    let projection_hash = row
                        .get::<Option<String>, _>("mind_projection_hash")
                        .ok_or("Mind Projection 缺少 state_hash")?;
                    if head_revision != projection_revision || head_hash != projection_hash {
                        return Err(format!(
                            "Context '{context_id}' 的 Mind Projection head/hash/revision 不一致"
                        )
                        .into());
                    }
                    let projection = postgres_snapshot_component::<Option<MindProjectionRecord>>(
                        &row,
                        "mind_json",
                    )?;
                    if projection.is_none() && Some(head_revision) != known_context_state_revision {
                        return Err("一致的 Mind Projection 没有返回投影内容".into());
                    }
                    projection.map(decode_legacy_context_state).transpose()?
                }
                _ => return Err(format!("Context '{context_id}' 的 Mind Projection 不完整").into()),
            }
        } else {
            None
        };
        #[cfg(feature = "context-db")]
        let context_state = if let Some(context_db) = &self.context_db {
            context_db.decode_context_state_snapshot_value(
                row.get::<JsonValue, _>("context_db_mind_json"),
            )?
        } else {
            legacy_mind
        };
        #[cfg(not(feature = "context-db"))]
        let context_state = legacy_mind;
        if context_state.is_none()
            && context_state_head
                .as_ref()
                .is_some_and(|head| Some(head.revision) != request.known_context_state_revision)
        {
            return Err(
                "ContextStore directory snapshot omitted a non-matching state payload".into(),
            );
        }
        ContextRuntimeDirectorySnapshot::from_components(
            postgres_snapshot_component(&row, "context_json")?,
            postgres_snapshot_component(&row, "cognitive_clock_json")?,
            context_state_head,
            context_state,
            postgres_snapshot_component::<ContextRuntimeSessionExclusions>(
                &row,
                "session_exclusions_json",
            )?,
            postgres_snapshot_component(&row, "sessions_json")?,
            postgres_snapshot_component(&row, "objectives_json")?,
            postgres_snapshot_component(&row, "work_assignments_json")?,
            postgres_snapshot_component(&row, "capability_bindings_json")?,
            postgres_snapshot_component(&row, "active_activations_json")?,
            postgres_snapshot_component(&row, "principal_bindings_json")?,
        )
        .map(Some)
    }

    async fn read_context_runtime_scheduler_snapshot(
        &self,
        context_id: &str,
        delivery_thread_ids: &[String],
        recent_terminal_limit: usize,
        group_limit: usize,
    ) -> Result<ContextRuntimeSchedulerSnapshot, StoreError> {
        let recent_terminal_limit = i64::try_from(recent_terminal_limit)?;
        let group_limit = i64::try_from(group_limit)?;
        let row = sqlx::query(
            r#"WITH
               delivery_ids(id) AS (
                 SELECT unnest($2::text[])
               ),
               active_ids AS (
                 SELECT id, 0::SMALLINT AS projection_bucket,
                        created_at AS order_time, id AS order_id
                 FROM threads
                 WHERE context_id = $1 AND status = 'open'
               ),
               delivery_projection_ids AS (
                 SELECT thread.id, 1::SMALLINT AS projection_bucket,
                        ''::TEXT AS order_time, thread.id AS order_id
                 FROM threads thread
                 JOIN delivery_ids requested ON requested.id = thread.id
                 WHERE thread.context_id = $1
                   AND thread.delivery_status IN ('pending', 'deferred')
                   AND NOT EXISTS (
                     SELECT 1 FROM active_ids active WHERE active.id = thread.id
                   )
               ),
               recent_candidates AS (
                 SELECT id, updated_at
                 FROM threads
                 WHERE context_id = $1
                   AND status IN ('completed', 'failed', 'cancelled')
                 ORDER BY updated_at DESC, id
                 LIMIT $3
               ),
               recent_projection_ids AS (
                 SELECT thread.id, 2::SMALLINT AS projection_bucket,
                        thread.updated_at AS order_time, thread.id AS order_id
                 FROM recent_candidates recent
                 JOIN threads thread ON thread.id = recent.id
                 WHERE thread.delivery_status NOT IN ('pending', 'deferred')
                   AND NOT EXISTS (
                     SELECT 1 FROM active_ids active WHERE active.id = thread.id
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM delivery_projection_ids delivery
                     WHERE delivery.id = thread.id
                   )
               ),
               projected_ids AS (
                 SELECT * FROM active_ids
                 UNION ALL SELECT * FROM delivery_projection_ids
                 UNION ALL SELECT * FROM recent_projection_ids
               ),
               projected_group_ids(id) AS (
                 SELECT DISTINCT thread.thread_group_id
                 FROM projected_ids projected
                 JOIN threads thread ON thread.id = projected.id
                 WHERE thread.thread_group_id IS NOT NULL
                 ORDER BY thread.thread_group_id
                 LIMIT $4
               ),
               thread_rows AS (
                 SELECT projected.projection_bucket, projected.order_time,
                        projected.order_id,
                   (to_jsonb(thread) - ARRAY[
                     'status', 'lifetime', 'supervisor_kind', 'supervisor_id',
                     'supervision_generation', 'origin_evaluation_id',
                     'parent_thread_id', 'thread_group_id',
                     'completion_contract_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'lifecycle', thread.status,
                     'supervision', jsonb_build_object(
                       'lifetime', thread.lifetime,
                       'supervisor_kind', thread.supervisor_kind,
                       'supervisor_id', thread.supervisor_id,
                       'generation', thread.supervision_generation,
                       'origin_evaluation_id', thread.origin_evaluation_id,
                       'parent_thread_id', thread.parent_thread_id,
                       'thread_group_id', thread.thread_group_id,
                       'completion_contract', thread.completion_contract_json
                     )
                   ) AS value
                 FROM projected_ids projected
                 JOIN threads thread ON thread.id = projected.id
               ),
               group_rows AS (
                 SELECT group_record.created_at, group_record.id,
                   (to_jsonb(group_record) - ARRAY[
                     'completion_contract_json', 'terminal_summary_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'completion_contract', group_record.completion_contract_json,
                     'terminal_summary', group_record.terminal_summary_json
                   ) AS value
                 FROM projected_group_ids selected
                 JOIN thread_groups group_record ON group_record.id = selected.id
                 WHERE group_record.context_id = $1
               ),
               member_rows AS (
                 SELECT member.group_id, member.ordinal, member.thread_id,
                        to_jsonb(member) AS value
                 FROM projected_group_ids selected
                 JOIN thread_group_members member ON member.group_id = selected.id
               ),
               outcome_rows AS (
                 SELECT member.group_id, member.ordinal, outcome.created_at,
                   (to_jsonb(outcome) - ARRAY[
                     'outcome_id', 'event_id', 'artifact_refs_json',
                     'evidence_refs_json', 'check_results_json',
                     'unresolved_failures_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'id', outcome.outcome_id,
                     'result_event_id', outcome.event_id,
                     'artifact_refs', outcome.artifact_refs_json,
                     'evidence_refs', outcome.evidence_refs_json,
                     'check_results', outcome.check_results_json,
                     'unresolved_failures', outcome.unresolved_failures_json
                   ) AS value
                 FROM projected_group_ids selected
                 JOIN thread_group_members member ON member.group_id = selected.id
                 JOIN thread_outcomes outcome ON outcome.thread_id = member.thread_id
               ),
               schedule_rows AS (
                 SELECT COALESCE(schedule.not_before, schedule.created_at) AS due_at,
                        schedule.id,
                   (to_jsonb(schedule) - 'dependency_thread_ids_json')
                   || jsonb_build_object(
                     'dependency_thread_ids', schedule.dependency_thread_ids_json
                   ) AS value
                 FROM active_ids active
                 JOIN schedules schedule ON schedule.thread_id = active.id
                 WHERE schedule.status = 'queued'
               ),
               signal_rows AS (
                 SELECT signal.sequence, signal.id, to_jsonb(signal) AS value
                 FROM projected_ids projected
                 JOIN thread_signals signal ON signal.thread_id = projected.id
                 WHERE signal.status = 'pending'
               )
               SELECT
                 COALESCE((SELECT jsonb_agg(value ORDER BY
                   projection_bucket, order_time,
                   CASE WHEN projection_bucket = 2 THEN order_id END DESC,
                   CASE WHEN projection_bucket != 2 THEN order_id END)
                   FROM thread_rows), '[]'::jsonb) AS threads_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY created_at, id)
                   FROM group_rows), '[]'::jsonb) AS thread_groups_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY group_id, ordinal, thread_id)
                   FROM member_rows), '[]'::jsonb) AS thread_group_members_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY group_id, ordinal, created_at)
                   FROM outcome_rows), '[]'::jsonb) AS thread_outcomes_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY due_at, id)
                   FROM schedule_rows), '[]'::jsonb) AS schedules_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY sequence, id)
                   FROM signal_rows), '[]'::jsonb) AS thread_signals_json"#,
        )
        .bind(context_id)
        .bind(delivery_thread_ids)
        .bind(recent_terminal_limit)
        .bind(group_limit)
        .fetch_one(&self.pool)
        .await?;

        ContextRuntimeSchedulerSnapshot::from_components(
            postgres_snapshot_component(&row, "threads_json")?,
            postgres_snapshot_component(&row, "thread_groups_json")?,
            postgres_snapshot_component(&row, "thread_group_members_json")?,
            postgres_snapshot_component(&row, "thread_outcomes_json")?,
            postgres_snapshot_component(&row, "schedules_json")?,
            postgres_snapshot_component(&row, "thread_signals_json")?,
        )
    }

    async fn read_context_activation_causality_snapshot(
        &self,
        context_id: &str,
        activation_id: &str,
        root_turn_id: &str,
        trigger_event_id: &str,
    ) -> Result<ContextActivationCausalitySnapshot, StoreError> {
        let row = sqlx::query(
            r#"WITH first_activation AS (
                 SELECT trigger_event_id, trigger_sequence
                 FROM thread_activations
                 WHERE context_id = $1 AND root_turn_id = $3
                 ORDER BY created_at, id
                 LIMIT 1
               ),
               activation_signal_rows AS (
                 SELECT link.ordinal, to_jsonb(signal) AS value
                 FROM activation_signals link
                 JOIN thread_signals signal ON signal.id = link.signal_id
                 WHERE link.activation_id = $2
               )
               SELECT
                 COALESCE((SELECT jsonb_agg(value ORDER BY ordinal)
                   FROM activation_signal_rows), '[]'::jsonb)
                   AS activation_signals_json,
                 COALESCE((SELECT
                   (to_jsonb(thread) - ARRAY[
                     'status', 'lifetime', 'supervisor_kind', 'supervisor_id',
                     'supervision_generation', 'origin_evaluation_id',
                     'parent_thread_id', 'thread_group_id',
                     'completion_contract_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'lifecycle', thread.status,
                     'supervision', jsonb_build_object(
                       'lifetime', thread.lifetime,
                       'supervisor_kind', thread.supervisor_kind,
                       'supervisor_id', thread.supervisor_id,
                       'generation', thread.supervision_generation,
                       'origin_evaluation_id', thread.origin_evaluation_id,
                       'parent_thread_id', thread.parent_thread_id,
                       'thread_group_id', thread.thread_group_id,
                       'completion_contract', thread.completion_contract_json
                     )
                   )
                   FROM threads thread
                   WHERE thread.context_id = $1 AND thread.root_turn_id = $3),
                   'null'::jsonb) AS thread_json,
                 COALESCE((SELECT jsonb_build_object(
                   'id', event.id, 'sequence', event.sequence,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', event.payload
                 ) FROM events event
                 WHERE event.context_id = $1 AND event.id = $4), 'null'::jsonb)
                   AS trigger_event_json,
                 COALESCE((SELECT jsonb_build_object(
                   'id', event.id, 'sequence', event.sequence,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', event.payload
                 ) FROM events event
                 WHERE event.context_id = $1 AND event.id = $3), 'null'::jsonb)
                   AS direct_root_event_json,
                 COALESCE((SELECT jsonb_build_object(
                   'id', event.id, 'sequence', event.sequence,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', event.payload
                 ) FROM first_activation first
                 JOIN events event ON event.id = first.trigger_event_id
                 WHERE event.context_id = $1), 'null'::jsonb)
                   AS first_trigger_event_json,
                 COALESCE(
                   (SELECT event.sequence FROM events event
                    WHERE event.context_id = $1 AND event.id = $3),
                   (SELECT trigger_sequence FROM first_activation)
                 ) AS root_sequence"#,
        )
        .bind(context_id)
        .bind(activation_id)
        .bind(root_turn_id)
        .bind(trigger_event_id)
        .fetch_one(&self.pool)
        .await?;
        let direct_root_event =
            postgres_snapshot_component::<Option<Event>>(&row, "direct_root_event_json")?;
        let first_trigger_event =
            postgres_snapshot_component::<Option<Event>>(&row, "first_trigger_event_json")?;
        let root_sequence = row
            .get::<Option<i64>, _>("root_sequence")
            .map(u64::try_from)
            .transpose()?;
        ContextActivationCausalitySnapshot::from_components(
            postgres_snapshot_component(&row, "activation_signals_json")?,
            postgres_snapshot_component(&row, "thread_json")?,
            postgres_snapshot_component(&row, "trigger_event_json")?,
            direct_root_event.or(first_trigger_event),
            root_sequence,
        )
    }

    async fn read_context_execution_resources_snapshot(
        &self,
        context_id: &str,
        principal_id: Option<&str>,
        target_limit: usize,
        authorization_limit: usize,
    ) -> Result<ContextExecutionResourcesSnapshot, StoreError> {
        let target_limit = i64::try_from(target_limit)?;
        let authorization_limit = i64::try_from(authorization_limit)?;
        let row = sqlx::query(
            r#"WITH
               background_job_rows AS (
                 SELECT job.created_at, job.id,
                   (to_jsonb(job) - ARRAY['request_json', 'result_refs_json']::TEXT[])
                   || jsonb_build_object(
                     'request', job.request_json,
                     'result_refs', job.result_refs_json
                   ) AS value
                 FROM execution_jobs job
                 WHERE job.context_id = $1 AND job.tool_name = 'exec/background'
                   AND job.status IN ('queued', 'waiting_approval', 'running')
               ),
               target_rows AS (
                 SELECT target.updated_at, target.id,
                   (to_jsonb(target) - ARRAY['capabilities_json', 'metadata_json']::TEXT[])
                   || jsonb_build_object(
                     'capabilities', target.capabilities_json,
                     'metadata', target.metadata_json
                   ) AS value
                 FROM execution_targets target
                 WHERE (($2::TEXT IS NULL AND target.owner_principal_id IS NULL)
                    OR ($2::TEXT IS NOT NULL AND (
                      target.owner_principal_id IS NULL OR target.owner_principal_id = $2
                    )))
                 ORDER BY target.updated_at DESC, target.id
                 LIMIT $3
               ),
               authorization_rows AS (
                 SELECT auth.updated_at, auth.id, to_jsonb(auth) AS value
                 FROM execution_target_authorizations auth
                 WHERE $2::TEXT IS NOT NULL
                   AND auth.owner_principal_id = $2
                 ORDER BY auth.updated_at DESC, auth.id
                 LIMIT $4
               )
               SELECT
                 COALESCE((SELECT jsonb_agg(value ORDER BY created_at, id)
                   FROM background_job_rows), '[]'::jsonb) AS background_jobs_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY updated_at DESC, id)
                   FROM target_rows), '[]'::jsonb) AS execution_targets_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY updated_at DESC, id)
                   FROM authorization_rows), '[]'::jsonb) AS target_authorizations_json"#,
        )
        .bind(context_id)
        .bind(principal_id)
        .bind(target_limit)
        .bind(authorization_limit)
        .fetch_one(&self.pool)
        .await?;
        ContextExecutionResourcesSnapshot::from_components(
            postgres_snapshot_component(&row, "background_jobs_json")?,
            postgres_snapshot_component(&row, "execution_targets_json")?,
            postgres_snapshot_component(&row, "target_authorizations_json")?,
        )
    }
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

fn context_capability_binding_from_pg_row(
    row: &PgRow,
) -> Result<ContextCapabilityBindingRecord, StoreError> {
    Ok(ContextCapabilityBindingRecord {
        context_id: row.get("context_id"),
        capability_id: row.get("capability_id"),
        enabled: row.get("enabled"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        updated_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("updated_at"))?
            .with_timezone(&Utc),
    })
}

#[async_trait::async_trait]
impl ContextCapabilityBindingStore for PostgresStore {
    async fn list_context_capability_bindings(
        &self,
        context_id: &str,
    ) -> Result<Vec<ContextCapabilityBindingRecord>, StoreError> {
        let rows = sqlx::query(
            "SELECT context_id, capability_id, enabled, revision, updated_at \
             FROM context_capability_bindings WHERE context_id = $1 ORDER BY capability_id",
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(context_capability_binding_from_pg_row)
            .collect()
    }

    async fn get_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
    ) -> Result<Option<ContextCapabilityBindingRecord>, StoreError> {
        let row = sqlx::query(
            "SELECT context_id, capability_id, enabled, revision, updated_at \
             FROM context_capability_bindings WHERE context_id = $1 AND capability_id = $2",
        )
        .bind(context_id)
        .bind(capability_id)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref()
            .map(context_capability_binding_from_pg_row)
            .transpose()
    }

    async fn update_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
        enabled: bool,
        expected_revision: u64,
    ) -> Result<ContextCapabilityBindingMutation, StoreError> {
        if capability_id.trim().is_empty() {
            return Err("capability_id must not be empty".into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let changed = if expected_revision == 0 {
            sqlx::query(
                "INSERT INTO context_capability_bindings \
                 (context_id, capability_id, enabled, revision, updated_at) \
                 SELECT $1, $2, $3, 1, $4 WHERE EXISTS \
                 (SELECT 1 FROM cognitive_contexts WHERE id = $1) \
                 ON CONFLICT(context_id, capability_id) DO NOTHING \
                 RETURNING context_id, capability_id, enabled, revision, updated_at",
            )
            .bind(context_id)
            .bind(capability_id)
            .bind(enabled)
            .bind(&now)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query(
                "UPDATE context_capability_bindings SET enabled = $1, revision = revision + 1, updated_at = $2 \
                 WHERE context_id = $3 AND capability_id = $4 AND revision = $5 \
                 RETURNING context_id, capability_id, enabled, revision, updated_at",
            )
            .bind(enabled)
            .bind(&now)
            .bind(context_id)
            .bind(capability_id)
            .bind(i64::try_from(expected_revision)?)
            .fetch_optional(&self.pool)
            .await?
        };
        if let Some(row) = changed.as_ref() {
            return Ok(ContextCapabilityBindingMutation::Updated(
                context_capability_binding_from_pg_row(row)?,
            ));
        }
        if let Some(current) = self
            .get_context_capability_binding(context_id, capability_id)
            .await?
        {
            return Ok(ContextCapabilityBindingMutation::Conflict(current));
        }
        let context_exists =
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM cognitive_contexts WHERE id = $1")
                .bind(context_id)
                .fetch_one(&self.pool)
                .await?
                > 0;
        if context_exists {
            return Err(format!(
                "Context capability binding revision conflict: expected {expected_revision}, current 0"
            )
            .into());
        }
        Ok(ContextCapabilityBindingMutation::NotFound)
    }
}

#[async_trait::async_trait]
impl StorageMaintenanceStore for PostgresStore {
    async fn readiness_probe(&self) -> Result<(), StoreError> {
        let _: i32 = sqlx::query_scalar("SELECT 1").fetch_one(&self.pool).await?;
        Ok(())
    }

    async fn prune_transient_storage(
        &self,
        policy: TransientStorageRetention,
    ) -> Result<StorageMaintenanceReport, StoreError> {
        if policy.batch_limit == 0 {
            return Ok(StorageMaintenanceReport::default());
        }
        let limit = i64::try_from(policy.batch_limit)?;
        let outbox_cutoff = policy
            .resolved_signal_outbox_before
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let credentials_cutoff = policy
            .expired_edge_credentials_before
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        let outbox = sqlx::query(
            r#"DELETE FROM signal_outbox
               WHERE event_id IN (
                 SELECT event_id FROM signal_outbox
                 WHERE status IN ('materialized', 'discarded')
                   AND resolved_at IS NOT NULL AND resolved_at <= $1
                 ORDER BY resolved_at, event_id LIMIT $2
               )"#,
        )
        .bind(&outbox_cutoff)
        .bind(limit)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        let pairing_codes = sqlx::query(
            r#"DELETE FROM execution_node_pairing_codes
               WHERE code_hash IN (
                 SELECT code_hash FROM execution_node_pairing_codes
                 WHERE expires_at <= $1
                 ORDER BY expires_at, code_hash LIMIT $2
               )"#,
        )
        .bind(&credentials_cutoff)
        .bind(limit)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        let challenges = sqlx::query(
            r#"DELETE FROM execution_node_challenges
               WHERE id IN (
                 SELECT id FROM execution_node_challenges
                 WHERE expires_at <= $1
                 ORDER BY expires_at, id LIMIT $2
               )"#,
        )
        .bind(&credentials_cutoff)
        .bind(limit)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(StorageMaintenanceReport {
            resolved_signal_outbox_deleted: outbox,
            expired_pairing_codes_deleted: pairing_codes,
            expired_challenges_deleted: challenges,
        })
    }
}

fn now_text() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

fn parse_time(value: &str) -> Result<DateTime<Utc>, StoreError> {
    // Morphz writes RFC 3339 timestamps, but the first PostgreSQL Execution
    // Target migration used `CURRENT_TIMESTAMP::text`, whose stable server
    // representation uses a space separator and may use an hour-only offset
    // (for example `2026-07-22 01:01:28.08005+00`). Accept that legacy value
    // so existing databases remain readable while all new writes stay RFC
    // 3339.
    let parsed = DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f%#z"))?;
    Ok(parsed.with_timezone(&Utc))
}

fn projection_from_row(row: &PgRow) -> Result<MindProjectionRecord, StoreError> {
    Ok(MindProjectionRecord {
        context_id: row.get("context_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))
            .map_err(|_| "Mind Projection revision 不能为负数")?,
        state: row.get("state_json"),
        state_hash: row.get("state_hash"),
        head_event_id: row.get("head_event_id"),
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
    })
}

fn timer_from_row(row: &PgRow) -> Result<RuntimeTimerRecord, StoreError> {
    let kind = match row.get::<String, _>("kind").as_str() {
        "schedule" => RuntimeTimerKind::Schedule,
        "objective_wait" => RuntimeTimerKind::ObjectiveWait,
        "objective_lease" => RuntimeTimerKind::ObjectiveLease,
        "background_wake" => RuntimeTimerKind::BackgroundWake,
        "thread_wait" => RuntimeTimerKind::ThreadWait,
        "activation_lease" => RuntimeTimerKind::ActivationLease,
        "delivery_flush" => RuntimeTimerKind::DeliveryFlush,
        other => return Err(format!("未知 Runtime Timer kind: {other}").into()),
    };
    let status = match row.get::<String, _>("status").as_str() {
        "pending" => RuntimeTimerStatus::Pending,
        "claimed" => RuntimeTimerStatus::Claimed,
        "fired" => RuntimeTimerStatus::Fired,
        "cancelled" => RuntimeTimerStatus::Cancelled,
        other => return Err(format!("未知 Runtime Timer status: {other}").into()),
    };
    Ok(RuntimeTimerRecord {
        id: row.get("id"),
        generation: u64::try_from(row.get::<i64, _>("generation"))
            .map_err(|_| "Runtime Timer generation 不能为负数")?,
        kind,
        owner_id: row.get("owner_id"),
        due_at: parse_time(&row.get::<String, _>("due_at"))?,
        status,
        payload: row.get("payload_json"),
        claimed_by: row.get("claimed_by"),
        claim_expires_at: row
            .get::<Option<String>, _>("claim_expires_at")
            .as_deref()
            .map(parse_time)
            .transpose()?,
        last_error: row.get("last_error"),
        created_at: parse_time(&row.get::<String, _>("created_at"))?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
        fired_at: row
            .get::<Option<String>, _>("fired_at")
            .as_deref()
            .map(parse_time)
            .transpose()?,
    })
}

fn parse_objective_status(value: &str) -> Result<ObjectiveStatus, StoreError> {
    match value {
        "active" => Ok(ObjectiveStatus::Active),
        "paused" => Ok(ObjectiveStatus::Paused),
        "blocked" => Ok(ObjectiveStatus::Blocked),
        "completed" => Ok(ObjectiveStatus::Completed),
        "cancelled" => Ok(ObjectiveStatus::Cancelled),
        "failed" => Ok(ObjectiveStatus::Failed),
        other => Err(format!("未知 Objective 状态: {other}").into()),
    }
}

fn objective_from_row(row: &PgRow) -> Result<ObjectiveRecord, StoreError> {
    let wait_condition = row
        .get::<Option<JsonValue>, _>("wait_condition_json")
        .map(serde_json::from_value::<ObjectiveWaitCondition>)
        .transpose()?;
    let completion_intent = row
        .get::<Option<JsonValue>, _>("completion_intent_json")
        .map(serde_json::from_value::<ObjectiveCompletionIntent>)
        .transpose()?;
    Ok(ObjectiveRecord {
        model_alias: row.get("model_alias"),
        reasoning_effort: row.get("reasoning_effort"),
        id: row.get("id"),
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        coordinator_session_id: row.get("coordinator_session_id"),
        delivery_session_id: row.get("delivery_session_id"),
        parent_objective_id: row.get("parent_objective_id"),
        source_event_id: row.get("source_event_id"),
        initiating_principal_id: row.get("initiating_principal_id"),
        stated_objective: row.get("stated_objective"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        generation: u64::try_from(row.get::<i64, _>("generation"))?,
        status: parse_objective_status(&row.get::<String, _>("status"))?,
        status_reason: row.get("status_reason"),
        wait_condition,
        completion_intent,
        active_evaluation_id: row.get("active_evaluation_id"),
        evaluation_lease_expires_at: row
            .get::<Option<String>, _>("evaluation_lease_expires_at")
            .as_deref()
            .map(parse_time)
            .transpose()?,
        continuation_sequence: u64::try_from(row.get::<i64, _>("continuation_sequence"))?,
        token_budget: row
            .get::<Option<i64>, _>("token_budget")
            .map(u64::try_from)
            .transpose()?,
        tokens_used: u64::try_from(row.get::<i64, _>("tokens_used"))?,
        time_used_seconds: u64::try_from(row.get::<i64, _>("time_used_seconds"))?,
        created_at: parse_time(&row.get::<String, _>("created_at"))?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
    })
}

fn validate_stated_objective(stated_objective: &str) -> Result<&str, StoreError> {
    let stated_objective = stated_objective.trim();
    if stated_objective.is_empty() {
        return Err("Objective 目标不能为空".into());
    }
    if stated_objective.chars().count() > 1_000_000 {
        return Err("Objective 目标超过 1,000,000 字符上限".into());
    }
    Ok(stated_objective)
}

async fn get_projection<'e, E>(
    executor: E,
    context_id: &str,
) -> Result<Option<MindProjectionRecord>, StoreError>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    sqlx::query(
        r#"SELECT projection.context_id, projection.revision,
                  projection.state_json, projection.state_hash,
                  head.head_event_id, projection.updated_at
           FROM mind_projections projection
           JOIN context_heads head ON head.context_id = projection.context_id
           WHERE projection.context_id = $1
             AND projection.revision = head.revision
             AND projection.state_hash = head.projection_hash"#,
    )
    .bind(context_id)
    .fetch_optional(executor)
    .await?
    .as_ref()
    .map(projection_from_row)
    .transpose()
}

/// Observe Context Head and Mind Projection in one PostgreSQL statement.
/// Under READ COMMITTED, a JOIN followed by a separate existence query can
/// see two different committed snapshots and falsely report corruption while
/// another Runtime is atomically installing the pair.
async fn get_projection_consistent(
    pool: &PgPool,
    context_id: &str,
) -> Result<Option<MindProjectionRecord>, StoreError> {
    let row = sqlx::query(
        r#"SELECT h.context_id AS head_context_id,
                  h.revision AS head_revision,
                  h.projection_hash AS head_projection_hash,
                  p.context_id AS projection_context_id,
                  p.context_id, p.revision, p.state_json, p.state_hash,
                  h.head_event_id, p.updated_at
           FROM (SELECT 1) anchor
           LEFT JOIN context_heads h ON h.context_id = $1
           LEFT JOIN mind_projections p ON p.context_id = $1"#,
    )
    .bind(context_id)
    .fetch_one(pool)
    .await?;
    let head_context_id = row.get::<Option<String>, _>("head_context_id");
    let projection_context_id = row.get::<Option<String>, _>("projection_context_id");
    match (head_context_id, projection_context_id) {
        (None, None) => Ok(None),
        (Some(_), Some(_)) => {
            let head_revision = row
                .get::<Option<i64>, _>("head_revision")
                .ok_or("Context Head 缺少 revision")?;
            let projection_revision = row
                .get::<Option<i64>, _>("revision")
                .ok_or("Mind Projection 缺少 revision")?;
            let head_hash = row
                .get::<Option<String>, _>("head_projection_hash")
                .ok_or("Context Head 缺少 projection_hash")?;
            let projection_hash = row
                .get::<Option<String>, _>("state_hash")
                .ok_or("Mind Projection 缺少 state_hash")?;
            if head_revision != projection_revision || head_hash != projection_hash {
                return Err(format!(
                    "Context '{context_id}' 的 Mind Projection head/hash/revision 不一致"
                )
                .into());
            }
            projection_from_row(&row).map(Some)
        }
        _ => Err(format!("Context '{context_id}' 的 Mind Projection 不完整").into()),
    }
}

async fn project_attention_acknowledgement_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    context_id: &str,
    sequence: u64,
) -> Result<(), StoreError> {
    if event.topic != "runtime/attention_acknowledged" {
        return Ok(());
    }
    let key = event
        .payload
        .get("key")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 key")?;
    let source_kind = event
        .payload
        .get("source_kind")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 source_kind")?;
    let source_id = event
        .payload
        .get("source_id")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 source_id")?;
    let source_revision = event
        .payload
        .get("source_revision")
        .and_then(JsonValue::as_u64)
        .ok_or("attention acknowledgement 缺少 source_revision")?;
    let acknowledged_by = event
        .payload
        .get("acknowledged_by")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 acknowledged_by")?;
    sqlx::query(
        r#"INSERT INTO attention_acknowledgements
           (context_id, key, event_id, event_sequence, source_kind, source_id,
            source_revision, acknowledged_by, rationale, acknowledged_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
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
    )
    .bind(context_id)
    .bind(key)
    .bind(&event.id)
    .bind(i64::try_from(sequence)?)
    .bind(source_kind)
    .bind(source_id)
    .bind(i64::try_from(source_revision)?)
    .bind(acknowledged_by)
    .bind(event.payload.get("rationale").and_then(JsonValue::as_str))
    .bind(
        event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn enqueue_recall_document_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    document: &RecallDocument,
) -> Result<(), StoreError> {
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let document = crate::memory::canonicalize_recall_document(document.clone());
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, created_at, updated_at)
           VALUES ($1, $2, $3, 1, $4, 'pending', 0, $5, $5, $5)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             generation = recall_projection_outbox.generation + 1,
             document_json = EXCLUDED.document_json,
             status = 'pending', attempts = 0,
             available_at = EXCLUDED.available_at,
             claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
             updated_at = EXCLUDED.updated_at"#,
    )
    .bind(&document.context_id)
    .bind(document.document_kind.as_str())
    .bind(&document.document_id)
    .bind(serde_json::to_value(&document)?)
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn enqueue_event_recall_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    context_id: &str,
    retired: bool,
) -> Result<(), StoreError> {
    if !crate::memory::event_has_recall_value(event) {
        return Ok(());
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, created_at, updated_at)
           VALUES ($1, 'event', $2, 1, $3, 'pending', 0, $4, $4, $4)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             generation = recall_projection_outbox.generation + 1,
             document_json = EXCLUDED.document_json,
             status = 'pending', attempts = 0,
             available_at = EXCLUDED.available_at,
             claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
             updated_at = EXCLUDED.updated_at"#,
    )
    .bind(context_id)
    .bind(&event.id)
    .bind(serde_json::json!({ "retired": retired }))
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

struct EventAppendInTx {
    inserted: bool,
    sequence: i64,
}

async fn project_session_timeline_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    sequence: i64,
) -> Result<(), StoreError> {
    use super::session_timeline::MutationKind;

    project_event_lane_route(tx, event).await?;
    let Some(entry) = super::session_timeline::classify(event, sequence) else {
        return Ok(());
    };
    match entry.kind {
        MutationKind::Input | MutationKind::Progress => {
            sqlx::query(
                "INSERT INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final, metadata_only) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, TRUE, $9) \
                 ON CONFLICT(session_id, entry_id) DO NOTHING",
            )
            .bind(&entry.session_id)
            .bind(&entry.entry_id)
            .bind(&entry.source_event_id)
            .bind(entry.source_sequence)
            .bind(&entry.root_turn_id)
            .bind(&entry.attempt_id)
            .bind(entry.visible_at_micros)
            .bind(entry.display_kind)
            .bind(entry.metadata_only)
            .execute(&mut **tx)
            .await?;
        }
        MutationKind::Stream => {
            let applied = sqlx::query(
                "INSERT INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, FALSE) \
                 ON CONFLICT(session_id, entry_id) DO UPDATE SET \
                   output_visible_at_micros = COALESCE(session_message_timeline.output_visible_at_micros, EXCLUDED.output_visible_at_micros), \
                   visible_at_micros = COALESCE(session_message_timeline.output_visible_at_micros, EXCLUDED.output_visible_at_micros), \
                   source_event_id = CASE WHEN NOT session_message_timeline.is_final AND EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.source_event_id ELSE session_message_timeline.source_event_id END, \
                   source_sequence = CASE WHEN NOT session_message_timeline.is_final AND EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.source_sequence ELSE session_message_timeline.source_sequence END \
                 WHERE session_message_timeline.root_turn_id = EXCLUDED.root_turn_id \
                   AND session_message_timeline.attempt_id IS NOT DISTINCT FROM EXCLUDED.attempt_id",
            )
            .bind(&entry.session_id)
            .bind(&entry.entry_id)
            .bind(&entry.source_event_id)
            .bind(entry.source_sequence)
            .bind(&entry.root_turn_id)
            .bind(&entry.attempt_id)
            .bind(entry.visible_at_micros)
            .bind(entry.display_kind)
            .execute(&mut **tx)
            .await?;
            if applied.rows_affected() != 1 {
                return Err("Session publication attempt was reused for another input root".into());
            }
        }
        MutationKind::Final => {
            let applied = sqlx::query(
                "INSERT INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, TRUE) \
                 ON CONFLICT(session_id, entry_id) DO UPDATE SET \
                   source_event_id = CASE WHEN NOT session_message_timeline.is_final OR EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.source_event_id ELSE session_message_timeline.source_event_id END, \
                   source_sequence = CASE WHEN NOT session_message_timeline.is_final \
                     THEN EXCLUDED.source_sequence ELSE GREATEST(session_message_timeline.source_sequence, EXCLUDED.source_sequence) END, \
                   display_kind = CASE WHEN NOT session_message_timeline.is_final OR EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.display_kind ELSE session_message_timeline.display_kind END, \
                   is_final = TRUE \
                 WHERE session_message_timeline.root_turn_id = EXCLUDED.root_turn_id \
                   AND session_message_timeline.attempt_id IS NOT DISTINCT FROM EXCLUDED.attempt_id",
            )
            .bind(&entry.session_id)
            .bind(&entry.entry_id)
            .bind(&entry.source_event_id)
            .bind(entry.source_sequence)
            .bind(&entry.root_turn_id)
            .bind(&entry.attempt_id)
            .bind(entry.visible_at_micros)
            .bind(entry.display_kind)
            .execute(&mut **tx)
            .await?;
            if applied.rows_affected() != 1 {
                return Err("Session publication attempt was reused for another input root".into());
            }
        }
    }
    project_lane_in_transaction(tx, event, &entry).await?;
    Ok(())
}

async fn append_event_with_sequence_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
) -> Result<EventAppendInTx, StoreError> {
    let timestamp = event
        .timestamp
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
    let context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .or(session_id);
    let thread_id = causal_payload_string(event, "thread_id");
    let activation_id = causal_payload_string(event, "activation_id");
    let root_turn_id = causal_payload_string(event, "root_turn_id");
    let objective_id = causal_payload_string(event, "objective_id");
    let inserted_sequence = sqlx::query_scalar::<_, i64>(
        r#"INSERT INTO events
           (id, timestamp, actor, type, topic, context_id, session_id,
            thread_id, activation_id, root_turn_id, objective_id, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT(id) DO NOTHING
           RETURNING sequence"#,
    )
    .bind(&event.id)
    .bind(&timestamp)
    .bind(&event.actor)
    .bind(&event.event_type)
    .bind(&event.topic)
    .bind(context_id)
    .bind(session_id)
    .bind(thread_id)
    .bind(activation_id)
    .bind(root_turn_id)
    .bind(objective_id)
    .bind(JsonValue::Object(event.payload.clone()))
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(sequence) = inserted_sequence {
        project_session_timeline_in_tx(tx, event, sequence).await?;
        if let Some(context_id) = context_id {
            project_attention_acknowledgement_in_tx(
                tx,
                event,
                context_id,
                u64::try_from(sequence)?,
            )
            .await?;
            enqueue_event_recall_in_tx(tx, event, context_id, false).await?;
        }
        project_observation_in_tx(tx, event).await?;
        for companion in crate::session_io::response::evaluation_publications(event) {
            Box::pin(append_event_with_sequence_in_tx(tx, &companion)).await?;
        }
        return Ok(EventAppendInTx {
            inserted: true,
            sequence,
        });
    }
    let existing = sqlx::query(
        r#"SELECT sequence, timestamp, actor, type, topic, context_id, session_id, payload
           FROM events WHERE id = $1"#,
    )
    .bind(&event.id)
    .fetch_one(&mut **tx)
    .await?;
    let same = existing.get::<String, _>("timestamp") == timestamp
        && existing.get::<String, _>("actor") == event.actor
        && existing.get::<String, _>("type") == event.event_type
        && existing.get::<String, _>("topic") == event.topic
        && existing.get::<Option<String>, _>("context_id").as_deref() == context_id
        && existing.get::<Option<String>, _>("session_id").as_deref() == session_id
        && existing.get::<JsonValue, _>("payload") == JsonValue::Object(event.payload.clone());
    if !same {
        return Err(format!("Event ID '{}' 已被不同内容占用", event.id).into());
    }
    // Idempotent replay must not re-enqueue an already projected Event.
    Ok(EventAppendInTx {
        inserted: false,
        sequence: existing.get("sequence"),
    })
}

async fn append_event_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
) -> Result<bool, StoreError> {
    Ok(append_event_with_sequence_in_tx(tx, event).await?.inserted)
}

async fn upsert_recall_document_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    document: &RecallDocument,
) -> Result<(), StoreError> {
    let document = crate::memory::canonicalize_recall_document(document.clone());
    let search_term_keys =
        crate::memory::lexical::recall_term_keys(document.searchable_text.split_whitespace());
    sqlx::query(
        r#"INSERT INTO recall_documents
           (context_id, document_kind, document_id, revision, searchable_text,
            search_term_keys, preview, retired, updated_sequence, state_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             revision = EXCLUDED.revision,
             searchable_text = EXCLUDED.searchable_text,
             search_term_keys = EXCLUDED.search_term_keys,
             preview = EXCLUDED.preview,
             retired = EXCLUDED.retired,
             updated_sequence = EXCLUDED.updated_sequence,
             state_hash = EXCLUDED.state_hash
           WHERE EXCLUDED.document_kind = 'frame'
              OR EXCLUDED.updated_sequence >= recall_documents.updated_sequence"#,
    )
    .bind(&document.context_id)
    .bind(document.document_kind.as_str())
    .bind(&document.document_id)
    .bind(i64::try_from(document.revision)?)
    .bind(&document.searchable_text)
    .bind(&search_term_keys)
    .bind(&document.preview)
    .bind(document.retired)
    .bind(i64::try_from(document.updated_sequence)?)
    .bind(&document.state_hash)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn event_has_projection_route(event: &Event) -> bool {
    event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .is_some()
        && (event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .is_some()
            || (event.topic == "chat/context_observation"
                && event
                    .payload
                    .get("context_wide")
                    .and_then(JsonValue::as_bool)
                    == Some(true)))
}

async fn project_observation_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
) -> Result<(), StoreError> {
    if !crate::event::is_context_observation(event) || !event_has_projection_route(event) {
        return Ok(());
    }
    let context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .expect("event_has_projection_route 已验证 context_id");
    let session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
    sqlx::query(
        r#"INSERT INTO session_projections
           (event_id, context_id, session_id, event_sequence)
           SELECT $1, $2, $3, sequence FROM events WHERE id = $1
           ON CONFLICT(event_id) DO NOTHING"#,
    )
    .bind(&event.id)
    .bind(context_id)
    .bind(session_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn stored_event_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event_id: &str,
    context_id: &str,
) -> Result<Option<Event>, StoreError> {
    let row = sqlx::query(
        r#"SELECT sequence, id, timestamp, actor, type, topic, payload
           FROM events WHERE id = $1 AND context_id = $2"#,
    )
    .bind(event_id)
    .bind(context_id)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|row| {
        let payload = row.get::<JsonValue, _>("payload");
        Ok(Event {
            id: row.get("id"),
            sequence: u64::try_from(row.get::<i64, _>("sequence")).ok(),
            timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
            actor: row.get("actor"),
            event_type: row.get("type"),
            topic: row.get("topic"),
            payload: serde_json::from_value(payload)?,
        })
    })
    .transpose()
}

async fn mutate_session_projection_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    mutation: &SessionProjectionMutation,
) -> Result<(), StoreError> {
    for event_id in &mutation.retired_event_ids {
        sqlx::query("DELETE FROM session_projections WHERE event_id = $1 AND context_id = $2")
            .bind(event_id)
            .bind(context_id)
            .execute(&mut **tx)
            .await?;
        if let Some(event) = stored_event_in_tx(tx, event_id, context_id).await? {
            enqueue_event_recall_in_tx(tx, &event, context_id, true).await?;
        }
    }
    for event_id in &mutation.restored_event_ids {
        if let Some(event) = stored_event_in_tx(tx, event_id, context_id).await? {
            project_observation_in_tx(tx, &event).await?;
            enqueue_event_recall_in_tx(tx, &event, context_id, false).await?;
        }
    }
    Ok(())
}

/// PostgreSQL counterpart of SQLite's direct internal scheduler delivery.
/// The caller owns the transaction which appended `event`, so no durable
/// internal state is ever represented by an eventually interpreted Outbox
/// row.
async fn append_direct_thread_signal_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    thread_id: &str,
) -> Result<bool, StoreError> {
    let thread = sqlx::query(
        "SELECT generation, initiating_principal_id, status FROM threads WHERE id = $1 FOR SHARE",
    )
    .bind(thread_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| format!("Direct Thread Signal 目标 Thread '{thread_id}' 不存在"))?;
    let status: String = thread.get("status");
    let signal_id = crate::memory::stable_thread_signal_id(&event.id);
    let explicit_parent_activation_id = event
        .payload
        .get("parent_activation_id")
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);
    let causal_activation_id = event
        .payload
        .get("activation_id")
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);
    let parent_activation_id = if explicit_parent_activation_id.is_some() {
        explicit_parent_activation_id
    } else if let Some(candidate) = causal_activation_id {
        sqlx::query_scalar::<_, i64>(
            "SELECT 1::BIGINT FROM thread_activations WHERE id = $1 LIMIT 1",
        )
        .bind(&candidate)
        .fetch_optional(&mut **tx)
        .await?
        .map(|_| candidate)
    } else {
        None
    };
    if let Some(existing) = sqlx::query(
        "SELECT id, thread_id, parent_activation_id FROM thread_signals WHERE event_id = $1",
    )
    .bind(&event.id)
    .fetch_optional(&mut **tx)
    .await?
    {
        let existing_id: String = existing.get("id");
        let existing_thread_id: String = existing.get("thread_id");
        if existing_id != signal_id || existing_thread_id != thread_id {
            return Err(format!(
                "Direct Thread Signal Event '{}' 已路由到不同 Signal/Thread",
                event.id
            )
            .into());
        }
        let existing_parent_activation_id: Option<String> = existing.get("parent_activation_id");
        if let Some(parent_activation_id) = parent_activation_id.as_deref() {
            match existing_parent_activation_id.as_deref() {
                Some(existing) if existing != parent_activation_id => {
                    return Err(format!(
                        "Direct Thread Signal Event '{}' 已绑定不同 parent Activation",
                        event.id
                    )
                    .into());
                }
                None => {
                    sqlx::query(
                        "UPDATE thread_signals SET parent_activation_id = $1 WHERE id = $2 AND parent_activation_id IS NULL",
                    )
                    .bind(parent_activation_id)
                    .bind(&signal_id)
                    .execute(&mut **tx)
                    .await?;
                }
                Some(_) => {}
            }
        }
        return Ok(false);
    }
    if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
        return Err(format!(
            "Direct Thread Signal 不能投递到已终结 Thread '{thread_id}' ({status})"
        )
        .into());
    }
    let sequence: i64 = sqlx::query_scalar("SELECT sequence FROM events WHERE id = $1")
        .bind(&event.id)
        .fetch_one(&mut **tx)
        .await?;
    let thread_generation: i64 = thread.get("generation");
    let principal_id: Option<String> = thread.get("initiating_principal_id");
    let inserted = sqlx::query(
        r#"INSERT INTO thread_signals
           (id, thread_id, thread_generation, event_id, principal_id, sequence, kind,
            parent_activation_id, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
           ON CONFLICT DO NOTHING"#,
    )
    .bind(&signal_id)
    .bind(thread_id)
    .bind(thread_generation)
    .bind(&event.id)
    .bind(&principal_id)
    .bind(sequence)
    .bind(&event.topic)
    .bind(&parent_activation_id)
    .bind(
        event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
    )
    .execute(&mut **tx)
    .await?;
    let stored = sqlx::query(
        "SELECT id, thread_id, thread_generation, sequence, kind, parent_activation_id FROM thread_signals WHERE event_id = $1",
    )
    .bind(&event.id)
    .fetch_one(&mut **tx)
    .await?;
    if stored.get::<String, _>("id") != signal_id
        || stored.get::<String, _>("thread_id") != thread_id
        || stored.get::<i64, _>("thread_generation") != thread_generation
        || stored.get::<i64, _>("sequence") != sequence
        || stored.get::<String, _>("kind") != event.topic
        || stored.get::<Option<String>, _>("parent_activation_id") != parent_activation_id
    {
        return Err(format!(
            "Event '{}' 已被不同的 Direct Thread Signal route 占用",
            event.id
        )
        .into());
    }
    sqlx::query(
        r#"UPDATE signal_outbox SET status = 'discarded', signal_id = $1, resolved_at = $2
           WHERE event_id = $3 AND status != 'discarded'"#,
    )
    .bind(&signal_id)
    .bind(now_text())
    .bind(&event.id)
    .execute(&mut **tx)
    .await?;
    Ok(inserted.rows_affected() == 1)
}

async fn insert_snapshot_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    projection: &NewMindProjection,
    head_event_id: &str,
    created_at: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        r#"INSERT INTO mind_snapshots
           (id, context_id, revision, state_json, state_hash, head_event_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT(context_id, revision) DO UPDATE SET
             id = EXCLUDED.id,
             state_json = EXCLUDED.state_json,
             state_hash = EXCLUDED.state_hash,
             head_event_id = EXCLUDED.head_event_id,
             created_at = EXCLUDED.created_at"#,
    )
    .bind(format!(
        "mind_snapshot_{}_{}",
        projection.context_id, projection.revision
    ))
    .bind(&projection.context_id)
    .bind(i64::try_from(projection.revision)?)
    .bind(&projection.state)
    .bind(&projection.state_hash)
    .bind(head_event_id)
    .bind(created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn requires_snapshot(event: &Event, revision: u64) -> bool {
    revision.is_multiple_of(64)
        || event
            .payload
            .get("changes")
            .and_then(JsonValue::as_array)
            .is_some_and(|changes| {
                changes.iter().any(|change| {
                    matches!(
                        change.get("operation").and_then(JsonValue::as_str),
                        Some("checkpoint" | "rollback")
                    )
                })
            })
}

#[async_trait::async_trait]
impl EventStore for PostgresStore {
    async fn event_input_previews(
        &self,
        context: &str,
        ids: &[String],
    ) -> Result<Vec<(String, String)>, StoreError> {
        crate::memory::event_tail::input_previews!(sqlx::Postgres, &self.pool, context, ids, true)
    }
    async fn event_tail_checkpoint(
        &self,
    ) -> Result<crate::memory::event_tail::EventTailCursor, StoreError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await?;
        let transactions = sqlx::query_scalar::<_, String>(
            "SELECT CAST(pg_snapshot_xip(pg_current_snapshot()) AS TEXT) LIMIT 1025",
        )
        .fetch_all(&mut *tx)
        .await?;
        if transactions.len() > 1024 {
            return Err("Event snapshot exceeds transaction budget".into());
        }
        let sequence: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(sequence),0) FROM events")
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(crate::memory::event_tail::EventTailCursor {
            sequence: u64::try_from(sequence)?,
            transactions: transactions
                .into_iter()
                .map(|id| {
                    Ok(crate::memory::event_tail::PendingTransaction {
                        id: id.parse()?,
                        after: 0,
                    })
                })
                .collect::<Result<Vec<_>, StoreError>>()?,
        })
    }
    async fn read_event_tail_page(
        &self,
        cursor: &crate::memory::event_tail::EventTailCursor,
        limit: usize,
    ) -> Result<crate::memory::event_tail::EventTailPage, StoreError> {
        use crate::memory::event_tail::*;
        validate(cursor, limit)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await?;
        let active = sqlx::query_scalar::<_, String>(
            "SELECT CAST(pg_snapshot_xip(pg_current_snapshot()) AS TEXT) LIMIT 1025",
        )
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|id| id.parse::<u64>())
        .collect::<Result<std::collections::HashSet<_>, _>>()?;
        if active.len() > 1024 {
            return Err("Event snapshot exceeds transaction budget".into());
        }
        let mut next = cursor.clone();
        for id in &active {
            if !next.transactions.iter().any(|t| t.id == *id) {
                next.transactions
                    .push(PendingTransaction { id: *id, after: 0 });
            }
        }
        if next.transactions.len() > 1024 {
            return Err("Event snapshot exceeds retained transaction budget".into());
        }
        let ready = next
            .transactions
            .iter()
            .position(|t| !active.contains(&t.id));
        let mut rows = if let Some(index) = ready {
            let pending = &next.transactions[index];
            sqlx::query("SELECT id,sequence FROM events WHERE append_xid=CAST(CAST($1 AS TEXT) AS xid8) AND sequence>$2 AND sequence<=$3 ORDER BY sequence LIMIT $4").bind(pending.id.to_string()).bind(i64::try_from(pending.after)?).bind(i64::try_from(cursor.sequence)?).bind((limit+1) as i64).fetch_all(&mut *tx).await?
        } else {
            sqlx::query(
                "SELECT id,sequence FROM events WHERE sequence>$1 ORDER BY sequence LIMIT $2",
            )
            .bind(i64::try_from(cursor.sequence)?)
            .bind((limit + 1) as i64)
            .fetch_all(&mut *tx)
            .await?
        };
        let more = rows.len() > limit;
        rows.truncate(limit);
        let mut records = Vec::new();
        for row in rows {
            let id: String = row.get("id");
            if id.len() > 512 {
                return Err("Event locator exceeds byte budget".into());
            }
            records.push(EventLocator {
                id,
                sequence: u64::try_from(row.get::<i64, _>("sequence"))?,
            });
        }
        if let Some(index) = ready {
            if more {
                next.transactions[index].after = records
                    .last()
                    .ok_or("Event locator page did not advance")?
                    .sequence;
            } else {
                next.transactions.remove(index);
            }
        } else if let Some(last) = records.last() {
            next.sequence = last.sequence;
        }
        tx.commit().await?;
        Ok(EventTailPage {
            records,
            next,
            has_more: ready.is_some() || more,
        })
    }

    fn subscribe_event_changes(&self) -> Result<tokio::sync::watch::Receiver<u64>, StoreError> {
        Ok(self.event_change_notify.subscribe())
    }
    async fn append(&self, event: Event) -> Result<(), StoreError> {
        self.append_batch(vec![EventAppend { event }]).await
    }

    async fn append_to_thread(&self, event: Event, thread_id: &str) -> Result<(), StoreError> {
        let mut tx = self.pool.begin().await?;
        append_event_in_tx(&mut tx, &event).await?;
        append_direct_thread_signal_in_tx(&mut tx, &event, thread_id).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn append_batch(&self, entries: Vec<EventAppend>) -> Result<(), StoreError> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        for entry in &entries {
            append_event_in_tx(&mut tx, &entry.event).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn event_session_points(
        &self,
        context_id: &str,
        event_ids: &[String],
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
        if event_ids.is_empty() {
            return Ok(Vec::new());
        }
        if event_ids.len() > 500 {
            return Err("Event candidate budget exceeded".into());
        }
        let mut query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
            "SELECT DISTINCT COALESCE(session_id,payload->>'session_id') AS session_id FROM events WHERE COALESCE(context_id,payload->>'context_id')=",
        );
        query
            .push_bind(context_id)
            .push(" AND COALESCE(session_id,payload->>'session_id') IS NOT NULL AND id IN (");
        {
            let mut ids = query.separated(",");
            for id in event_ids {
                ids.push_bind(id);
            }
        }
        query.push(") LIMIT 500");
        let rows = query.build().fetch_all(&self.pool).await?;
        Ok(rows.iter().map(|row| row.get("session_id")).collect())
    }

    async fn query(&self, filter: QueryFilter) -> Result<Vec<Event>, StoreError> {
        let forward_by_sequence = filter.after_sequence.is_some();
        let mut builder = QueryBuilder::<Postgres>::new(
            "SELECT sequence, id, timestamp, actor, type, topic, payload FROM events WHERE TRUE",
        );
        if filter.main_presentation_only {
            builder.push(" AND main_presentation = 1");
        }
        if let Some(lane) = filter.lane_id.as_ref() {
            builder.push(" AND lane_id = ").push_bind(lane);
        }
        if filter.main_conversation_only {
            let topics = crate::sdk::conversation_event_topics()
                .iter()
                .map(|topic| format!("'{topic}'"))
                .collect::<Vec<_>>()
                .join(",");
            builder.push(format!(
                " AND main_presentation = 1 AND topic IN ({topics})"
            ));
        }
        if let Some(event_id) = filter.event_id {
            builder.push(" AND id = ").push_bind(event_id);
        }
        if !filter.event_ids.is_empty() {
            builder.push(" AND id IN (");
            let mut separated = builder.separated(", ");
            for event_id in &filter.event_ids {
                separated.push_bind(event_id);
            }
            builder.push(")");
        }
        if !filter.excluded_event_ids.is_empty() {
            builder.push(" AND id NOT IN (");
            let mut separated = builder.separated(", ");
            for event_id in &filter.excluded_event_ids {
                separated.push_bind(event_id);
            }
            builder.push(")");
        }
        if let Some(sequence) = filter.sequence {
            builder
                .push(" AND sequence = ")
                .push_bind(i64::try_from(sequence).unwrap_or(i64::MAX));
        }
        if let Some(context_id) = filter.context_id {
            builder.push(" AND context_id = ").push_bind(context_id);
        }
        if let Some(session_id) = filter.session_id {
            builder.push(" AND session_id = ").push_bind(session_id);
        } else if !filter.session_ids.is_empty() {
            builder.push(" AND (");
            if filter.include_context_wide {
                builder.push("session_id IS NULL OR ");
            }
            builder.push("session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in &filter.session_ids {
                separated.push_bind(session_id);
            }
            builder.push("))");
        } else if filter.include_context_wide {
            builder.push(" AND session_id IS NULL");
        }
        if let Some(after) = filter.after_sequence {
            builder
                .push(" AND sequence > ")
                .push_bind(i64::try_from(after).unwrap_or(i64::MAX));
        }
        if let Some(before) = filter.before_sequence {
            builder
                .push(" AND sequence < ")
                .push_bind(i64::try_from(before).unwrap_or(i64::MAX));
        }
        if let Some(through) = filter.through_sequence {
            builder
                .push(" AND sequence <= ")
                .push_bind(i64::try_from(through).unwrap_or(i64::MAX));
        }
        if let Some(snapshot) = filter.event_visibility_snapshot {
            builder.push(" AND pg_visible_in_snapshot((events.xmin::text)::xid8, CAST(");
            builder.push_bind(snapshot);
            builder.push(" AS pg_snapshot))");
        }
        if let Some(start) = filter.start_time {
            builder
                .push(" AND timestamp >= ")
                .push_bind(start.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        }
        if let Some(end) = filter.end_time {
            builder
                .push(" AND timestamp <= ")
                .push_bind(end.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        }
        if !filter.actors.is_empty() {
            builder.push(" AND actor IN (");
            let mut separated = builder.separated(", ");
            for actor in &filter.actors {
                separated.push_bind(actor);
            }
            builder.push(")");
        }
        if !filter.types.is_empty() {
            builder.push(" AND type IN (");
            let mut separated = builder.separated(", ");
            for event_type in &filter.types {
                separated.push_bind(event_type);
            }
            builder.push(")");
        }
        if let Some(topic) = filter.topic {
            if topic != "*" {
                if let Some(prefix) = topic.strip_suffix("/*") {
                    builder
                        .push(" AND topic LIKE ")
                        .push_bind(format!("{prefix}/%"));
                } else {
                    builder.push(" AND topic = ").push_bind(topic);
                }
            }
        }
        if !filter.topics.is_empty() {
            builder.push(" AND topic IN (");
            let mut separated = builder.separated(", ");
            for topic in &filter.topics {
                separated.push_bind(topic);
            }
            builder.push(")");
        }
        for topic in filter.excluded_topics {
            if topic == "*" {
                builder.push(" AND FALSE");
            } else if let Some(prefix) = topic.strip_suffix("/*") {
                builder
                    .push(" AND topic NOT LIKE ")
                    .push_bind(format!("{prefix}/%"));
            } else {
                builder.push(" AND topic != ").push_bind(topic);
            }
        }
        if let Some(thread_id) = filter.thread_id {
            builder.push(" AND thread_id = ").push_bind(thread_id);
        }
        if let Some(activation_id) = filter.activation_id {
            builder
                .push(" AND activation_id = ")
                .push_bind(activation_id);
        }
        if let Some(root_turn_id) = filter.root_turn_id {
            builder.push(" AND root_turn_id = ").push_bind(root_turn_id);
        }
        if let Some(attempt_id) = filter.attempt_id {
            builder
                .push(" AND payload->>'attempt_id' = ")
                .push_bind(attempt_id);
        }
        if let Some(objective_id) = filter.objective_id {
            builder.push(" AND objective_id = ").push_bind(objective_id);
        }
        let latest_k = filter.latest_k;
        if latest_k.is_some() {
            builder.push(" ORDER BY sequence DESC");
        } else if forward_by_sequence {
            builder.push(" ORDER BY sequence ASC");
        } else {
            builder.push(" ORDER BY timestamp ASC, sequence ASC");
        }
        if let Some(limit) = latest_k.or(filter.top_k) {
            builder
                .push(" LIMIT ")
                .push_bind(i64::try_from(limit).unwrap_or(i64::MAX));
        }
        let rows = builder.build().fetch_all(&self.pool).await?;
        let mut events = rows
            .into_iter()
            .map(|row| {
                let payload = row.get::<JsonValue, _>("payload");
                Ok(Event {
                    id: row.get("id"),
                    sequence: u64::try_from(row.get::<i64, _>("sequence")).ok(),
                    timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: payload
                        .as_object()
                        .cloned()
                        .ok_or("PostgreSQL Event payload 必须是 JSON object")?,
                })
            })
            .collect::<Result<Vec<_>, StoreError>>()?;
        if latest_k.is_some() {
            events.reverse();
        }
        Ok(events)
    }

    async fn list_thread_event_sources(
        &self,
        context_id: &str,
        thread_ids: &[String],
        event_type: &str,
        topics: &[&str],
        per_thread_limit: usize,
    ) -> Result<Vec<Event>, StoreError> {
        let pairs = super::thread_sources::pairs(thread_ids, topics);
        let limit = per_thread_limit.clamp(1, 129);
        let mut sources = super::thread_sources::Sources::new(limit);
        for batch in pairs.chunks(super::thread_sources::PAIR_BATCH) {
            let mut builder = postgres_thread_source_query(context_id, batch, event_type, limit);
            let rows = builder.build().fetch_all(&self.pool).await?;
            for row in rows {
                let sequence: i64 = row.get("sequence");
                let payload: JsonValue = row.get("payload");
                sources.insert(
                    row.get("thread_id"),
                    sequence,
                    Event {
                        id: row.get("id"),
                        sequence: u64::try_from(sequence).ok(),
                        timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                        actor: row.get("actor"),
                        event_type: row.get("type"),
                        topic: row.get("topic"),
                        payload: payload
                            .as_object()
                            .cloned()
                            .ok_or("PostgreSQL Event payload must be an object")?,
                    },
                );
            }
        }
        Ok(sources.finish())
    }

    async fn backfill_causal_projection_for_thread(
        &self,
        context_id: &str,
        session_id: &str,
        thread_id: &str,
        topic: &str,
    ) -> Result<(), StoreError> {
        // Legacy payloads are source records. The mutable Event columns are a
        // query projection and are filled lazily once per inspected Thread so
        // a Dashboard poll never falls back to JSON/substring scans.
        //
        // Callers invoke this before every read, because a Thread that spans
        // the projection upgrade has both projected and legacy rows and a
        // non-empty query is therefore no evidence that the fill already ran.
        // Settle that common case with a keyed read so a poll never opens a
        // write transaction once the Thread has been filled.
        let filled = sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(
                 SELECT 1 FROM event_causal_projection_backfills
                 WHERE context_id = $1 AND session_id = $2 AND thread_id = $3 AND topic = $4
               )"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(thread_id)
        .bind(topic)
        .fetch_one(&self.pool)
        .await?;
        if filled {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        let claimed = sqlx::query(
            r#"INSERT INTO event_causal_projection_backfills
               (context_id, session_id, thread_id, topic, completed_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT DO NOTHING"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(thread_id)
        .bind(topic)
        .bind(now_text())
        .execute(&mut *tx)
        .await?;
        if claimed.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(());
        }
        sqlx::query(
            r#"UPDATE events
               SET thread_id = COALESCE(
                       thread_id,
                       payload->>'thread_id',
                       payload #>> '{route,thread_id}'
                   ),
                   activation_id = COALESCE(
                       activation_id,
                       payload->>'activation_id',
                       payload #>> '{route,activation_id}'
                   ),
                   root_turn_id = COALESCE(
                       root_turn_id,
                       payload->>'root_turn_id',
                       payload #>> '{route,root_turn_id}'
                   ),
                   objective_id = COALESCE(
                       objective_id,
                       payload->>'objective_id',
                       payload #>> '{route,objective_id}'
                   )
               WHERE context_id = $1 AND session_id = $2 AND topic = $3
                 AND thread_id IS NULL
                 AND COALESCE(
                       payload->>'thread_id',
                       payload #>> '{route,thread_id}'
                   ) = $4"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(topic)
        .bind(thread_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn list_attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, StoreError> {
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1
               ORDER BY acknowledged_at DESC, event_sequence DESC"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(AttentionAcknowledgementRecord {
                    event_id: row.get("event_id"),
                    event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                    context_id: row.get("context_id"),
                    key: row.get("key"),
                    source_kind: row.get("source_kind"),
                    source_id: row.get("source_id"),
                    source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                    acknowledged_by: row.get("acknowledged_by"),
                    rationale: row.get("rationale"),
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
                })
            })
            .collect()
    }

    async fn get_attention_acknowledgement(
        &self,
        context_id: &str,
        key: &str,
    ) -> Result<Option<AttentionAcknowledgementRecord>, StoreError> {
        sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1 AND key = $2"#,
        )
        .bind(context_id)
        .bind(key)
        .fetch_optional(&self.pool)
        .await?
        .map(|row| {
            Ok(AttentionAcknowledgementRecord {
                event_id: row.get("event_id"),
                event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                context_id: row.get("context_id"),
                key: row.get("key"),
                source_kind: row.get("source_kind"),
                source_id: row.get("source_id"),
                source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                acknowledged_by: row.get("acknowledged_by"),
                rationale: row.get("rationale"),
                acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
            })
        })
        .transpose()
    }

    async fn list_attention_acknowledgements_bounded(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1
               ORDER BY acknowledged_at DESC, event_sequence DESC
               LIMIT $2"#,
        )
        .bind(context_id)
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(AttentionAcknowledgementRecord {
                    event_id: row.get("event_id"),
                    event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                    context_id: row.get("context_id"),
                    key: row.get("key"),
                    source_kind: row.get("source_kind"),
                    source_id: row.get("source_id"),
                    source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                    acknowledged_by: row.get("acknowledged_by"),
                    rationale: row.get("rationale"),
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
                })
            })
            .collect()
    }

    async fn list_attention_acknowledgements_after(
        &self,
        context_id: &str,
        after_event_sequence: u64,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = $1 AND event_sequence > $2
               ORDER BY event_sequence, key
               LIMIT $3"#,
        )
        .bind(context_id)
        .bind(i64::try_from(after_event_sequence)?)
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(AttentionAcknowledgementRecord {
                    event_id: row.get("event_id"),
                    event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                    context_id: row.get("context_id"),
                    key: row.get("key"),
                    source_kind: row.get("source_kind"),
                    source_id: row.get("source_id"),
                    source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                    acknowledged_by: row.get("acknowledged_by"),
                    rationale: row.get("rationale"),
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at"))?,
                })
            })
            .collect()
    }
}

fn pg_recall_kind(value: &str) -> Result<RecallDocumentKind, StoreError> {
    match value {
        "event" => Ok(RecallDocumentKind::Event),
        "frame" => Ok(RecallDocumentKind::Frame),
        other => Err(format!("未知 Recall document kind: {other}").into()),
    }
}

async fn postgres_recall_capability(pool: &PgPool) -> Result<RecallIndexCapability, StoreError> {
    let indexed = sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS(
                    SELECT 1 FROM pg_indexes
                    WHERE indexname = 'idx_pg_recall_documents_terms'
                  )"#,
    )
    .fetch_one(pool)
    .await?;
    Ok(RecallIndexCapability {
        mode: if indexed {
            crate::memory::LexicalSearchMode::PostgresGinSegmented
        } else {
            crate::memory::LexicalSearchMode::ExactDocumentOnly
        },
        indexed,
        unicode_normalization: "nfkc+lowercase".to_string(),
        segmenter: crate::memory::RECALL_SEGMENTER.to_string(),
        detail: if indexed {
            "PostgreSQL GIN term-array index over whole Runtime-segmented documents".to_string()
        } else {
            "PostgreSQL Recall index unavailable; exact Recall document id only".to_string()
        },
    })
}

#[derive(Debug)]
struct PgRecallOutboxClaim {
    context_id: String,
    document_kind: RecallDocumentKind,
    document_id: String,
    generation: u64,
    document_json: JsonValue,
    claim_token: String,
}

async fn claim_pg_recall_outbox(
    pool: &PgPool,
    worker_id: &str,
    limit: usize,
) -> Result<Vec<PgRecallOutboxClaim>, StoreError> {
    let now = Utc::now();
    let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let lease_text =
        (now + chrono::Duration::seconds(30)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let mut tx = pool.begin().await?;
    let rows = sqlx::query(
        r#"SELECT context_id, document_kind, document_id, generation, document_json
           FROM recall_projection_outbox
           WHERE (status = 'pending' AND available_at <= $1)
              OR (status = 'processing' AND claim_expires_at <= $1)
           ORDER BY updated_at ASC, context_id, document_kind, document_id
           LIMIT $2
           FOR UPDATE SKIP LOCKED"#,
    )
    .bind(&now_text)
    .bind(i64::try_from(limit.clamp(1, 64))?)
    .fetch_all(&mut *tx)
    .await?;
    let mut claims = Vec::with_capacity(rows.len());
    for (index, row) in rows.into_iter().enumerate() {
        let context_id = row.get::<String, _>("context_id");
        let kind_text = row.get::<String, _>("document_kind");
        let document_id = row.get::<String, _>("document_id");
        let generation = u64::try_from(row.get::<i64, _>("generation"))?;
        let claim_token = format!("{worker_id}:{now_text}:{index}");
        sqlx::query(
            r#"UPDATE recall_projection_outbox
               SET status = 'processing', claimed_by = $1, claim_expires_at = $2, updated_at = $3
               WHERE context_id = $4 AND document_kind = $5 AND document_id = $6
                 AND generation = $7"#,
        )
        .bind(&claim_token)
        .bind(&lease_text)
        .bind(&now_text)
        .bind(&context_id)
        .bind(&kind_text)
        .bind(&document_id)
        .bind(i64::try_from(generation)?)
        .execute(&mut *tx)
        .await?;
        claims.push(PgRecallOutboxClaim {
            context_id,
            document_kind: pg_recall_kind(&kind_text)?,
            document_id,
            generation,
            document_json: row.get("document_json"),
            claim_token,
        });
    }
    tx.commit().await?;
    Ok(claims)
}

async fn materialize_pg_recall_claim(
    pool: &PgPool,
    claim: &PgRecallOutboxClaim,
) -> Result<Option<RecallDocument>, StoreError> {
    match claim.document_kind {
        RecallDocumentKind::Frame => Ok(Some(crate::memory::canonicalize_recall_document(
            serde_json::from_value(claim.document_json.clone())?,
        ))),
        RecallDocumentKind::Event => {
            let Some(row) = sqlx::query(
                r#"SELECT sequence, id, timestamp, actor, type, topic, payload
                   FROM events WHERE id = $1 AND context_id = $2"#,
            )
            .bind(&claim.document_id)
            .bind(&claim.context_id)
            .fetch_optional(pool)
            .await?
            else {
                return Ok(None);
            };
            let payload = row.get::<JsonValue, _>("payload");
            let event = Event {
                id: row.get("id"),
                sequence: u64::try_from(row.get::<i64, _>("sequence")).ok(),
                timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                actor: row.get("actor"),
                event_type: row.get("type"),
                topic: row.get("topic"),
                payload: payload
                    .as_object()
                    .cloned()
                    .ok_or("PostgreSQL Event payload 必须是 JSON object")?,
            };
            if !crate::memory::event_has_recall_value(&event) {
                return Ok(None);
            }
            let retired = claim
                .document_json
                .get("retired")
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            Ok(Some(crate::memory::event_recall_document_with_retired(
                &event,
                &claim.context_id,
                event.sequence.unwrap_or_default(),
                retired,
            )))
        }
    }
}

async fn finish_pg_recall_claim(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    claim: &PgRecallOutboxClaim,
    document: Option<&RecallDocument>,
) -> Result<bool, StoreError> {
    // Lock the exact generation before materializing it. A plain MVCC
    // `SELECT EXISTS` allowed a newer generation to be enqueued and projected
    // between this check and the document upsert; Frame documents deliberately
    // permit same-recency replacement, so that race could let the older worker
    // become the last writer. The row lock serializes generation replacement
    // with this finish transaction, matching SQLite's Writer boundary.
    let current = sqlx::query_scalar::<_, i64>(
        r#"SELECT 1::BIGINT FROM recall_projection_outbox
           WHERE context_id = $1 AND document_kind = $2 AND document_id = $3
             AND generation = $4 AND status = 'processing' AND claimed_by = $5
           FOR UPDATE"#,
    )
    .bind(&claim.context_id)
    .bind(claim.document_kind.as_str())
    .bind(&claim.document_id)
    .bind(i64::try_from(claim.generation)?)
    .bind(&claim.claim_token)
    .fetch_optional(&mut **tx)
    .await?
    .is_some();
    if !current {
        return Ok(false);
    }
    if let Some(document) = document {
        upsert_recall_document_in_tx(tx, document).await?;
    }
    sqlx::query(
        r#"DELETE FROM recall_projection_outbox
           WHERE context_id = $1 AND document_kind = $2 AND document_id = $3
             AND generation = $4 AND claimed_by = $5"#,
    )
    .bind(&claim.context_id)
    .bind(claim.document_kind.as_str())
    .bind(&claim.document_id)
    .bind(i64::try_from(claim.generation)?)
    .bind(&claim.claim_token)
    .execute(&mut **tx)
    .await?;
    Ok(true)
}

#[async_trait::async_trait]
impl super::SessionTimelineStore for PostgresStore {
    async fn lane_message_chunk(
        &self,
        session: &str,
        principal: Option<&str>,
        lane: &str,
        entry: &str,
        event: &str,
        offset: i64,
    ) -> Result<Option<crate::lane::MessageChunk>, Box<dyn std::error::Error + Send + Sync>> {
        if self.session_lane(session, principal, lane).await?.is_none() {
            return Err(crate::steering::conflict(
                "Lane is unavailable in this scope",
            ));
        }
        read_lane_chunk(&self.pool, session, lane, entry, event, offset).await
    }
    async fn session_event_sequence(
        &self,
        session_id: &str,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(sqlx::query_scalar::<_, i64>(
            "SELECT sequence FROM events WHERE session_id = $1 ORDER BY sequence DESC LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?
        .map(u64::try_from)
        .transpose()?)
    }
    async fn lane_root_route(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<crate::lane::LaneRootRoute>, Box<dyn std::error::Error + Send + Sync>> {
        read_lane_root_route(&self.pool, session_id, root_turn_id).await
    }

    async fn query_scoped_session_timeline(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        scope: &crate::lane::TimelineScope,
        before: Option<&super::SessionTimelineCursor>,
        limit: usize,
        text_only: bool,
    ) -> Result<Vec<super::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>> {
        if let crate::lane::TimelineScope::Lane { id } = scope {
            if self
                .session_lane(session_id, principal_id, id)
                .await?
                .is_none()
            {
                return Err(crate::steering::conflict(
                    "Lane is unavailable in this Principal/Session scope",
                ));
            }
        }
        self.session_timeline_page(
            session_id,
            before,
            limit.clamp(1, crate::lane::MAX_PAGE_ROWS + 1),
            None,
            text_only,
            Some(scope),
        )
        .await
    }

    async fn session_lane(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        lane_id: &str,
    ) -> Result<Option<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(read_lane_descriptors(
            &self.pool,
            session_id,
            principal_id,
            None,
            Some(lane_id),
            None,
            1,
        )
        .await?
        .pop())
    }

    async fn session_lanes(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        source_key: Option<&str>,
        before: Option<&crate::lane::LaneCursor>,
        limit: usize,
    ) -> Result<Vec<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>> {
        if let Some(key) = source_key {
            if key.is_empty() || key.len() > 512 {
                return Err("A bounded source key is required".into());
            }
        }
        read_lane_descriptors(
            &self.pool,
            session_id,
            principal_id,
            source_key,
            None,
            before,
            limit,
        )
        .await
    }

    async fn session_timeline_entry(
        &self,
        session_id: &str,
        entry_id: &str,
    ) -> Result<Option<super::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .session_timeline_page(session_id, None, 1, Some(entry_id), false, None)
            .await?
            .pop())
    }

    async fn query_session_timeline(
        &self,
        session_id: &str,
        before: Option<&super::SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<super::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>> {
        self.session_timeline_page(session_id, before, limit, None, false, None)
            .await
    }
    async fn query_session_text_timeline(
        &self,
        session_id: &str,
        before: Option<&super::SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<super::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>> {
        self.session_timeline_page(session_id, before, limit, None, true, None)
            .await
    }
}

fn session_timeline_page_statement(entry_id: bool, has_before: bool, text_only: bool) -> String {
    let statement = if entry_id {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.sequence AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.sequence AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = $1 AND t.entry_id = $2 LIMIT $3"
    } else if has_before {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.sequence AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.sequence AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = $1 AND \
               (t.visible_at_micros, t.entry_id) < ($2, $3) \
             ORDER BY t.visible_at_micros DESC, t.entry_id DESC LIMIT $4"
    } else {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.sequence AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.sequence AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = $1 \
             ORDER BY t.visible_at_micros DESC, t.entry_id DESC LIMIT $2"
    };
    if text_only {
        let parent = if entry_id {
            "SELECT * FROM session_message_timeline WHERE NOT metadata_only AND session_id = $1 AND entry_id = $2 LIMIT $3"
        } else if has_before {
            "SELECT * FROM session_message_timeline WHERE NOT metadata_only AND session_id = $1 AND (visible_at_micros, entry_id) < ($2, $3) ORDER BY visible_at_micros DESC, entry_id DESC LIMIT $4"
        } else {
            "SELECT * FROM session_message_timeline WHERE NOT metadata_only AND session_id = $1 ORDER BY visible_at_micros DESC, entry_id DESC LIMIT $2"
        };
        // LIMIT belongs to the ordered parent seek, before payload joins.
        // Each related root is an independent exact read, never a Session scan.
        statement
            .replace("FROM session_message_timeline t", &format!("FROM ({parent}) t"))
            .replace("JOIN events e ON e.id = t.source_event_id",
                "JOIN LATERAL (SELECT * FROM events WHERE id = t.source_event_id LIMIT 1) e ON TRUE")
            .replace("LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id",
                "LEFT JOIN LATERAL (SELECT * FROM events WHERE id = t.root_turn_id AND session_id = t.session_id AND id <> e.id LIMIT 1) r ON TRUE")
    } else {
        statement.to_owned()
    }
}

impl PostgresStore {
    async fn session_timeline_page(
        &self,
        session_id: &str,
        before: Option<&super::SessionTimelineCursor>,
        limit: usize,
        entry_id: Option<&str>,
        text_only: bool,
        scope: Option<&crate::lane::TimelineScope>,
    ) -> Result<Vec<super::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>> {
        let limit = i64::try_from(limit.clamp(1, 1_000))?;
        let (limit, earlier_omitted) = if let Some(crate::lane::TimelineScope::Lane { id }) = scope
        {
            lane_page_budget(&self.pool, session_id, id, before, limit, text_only).await?
        } else {
            (limit, false)
        };
        if limit == 0 {
            return Ok(Vec::new());
        }
        let statement = if let Some(scope) = scope {
            if entry_id.is_some() {
                return Err("An exact entry read cannot also select a lane page".into());
            }
            super::lanes::scoped_timeline_statement(
                &session_timeline_page_statement(false, before.is_some(), false),
                before.is_some(),
                scope,
                true,
                text_only,
            )
        } else {
            session_timeline_page_statement(entry_id.is_some(), before.is_some(), text_only)
        };
        let mut query = sqlx::query(&statement).bind(session_id);
        if let Some(crate::lane::TimelineScope::Lane { id }) = scope {
            query = query.bind(id);
        }
        if let Some(entry_id) = entry_id {
            query = query.bind(entry_id);
        }
        if let Some(before) = before {
            query = query.bind(before.visible_at_micros).bind(&before.entry_id);
        }
        let rows = query.bind(limit).fetch_all(&self.pool).await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let micros = row.get::<i64, _>("visible_at_micros");
            let payload = row.get::<JsonValue, _>("payload");
            let root_event = row
                .get::<Option<String>, _>("root_event_id")
                .map(|id| {
                    let payload = row
                        .get::<Option<JsonValue>, _>("root_payload")
                        .ok_or("Missing timeline root payload")?;
                    Ok::<_, Box<dyn std::error::Error + Send + Sync>>(Event {
                        id,
                        sequence: row
                            .get::<Option<i64>, _>("root_event_sequence")
                            .and_then(|sequence| u64::try_from(sequence).ok()),
                        timestamp: parse_time(
                            &row.get::<Option<String>, _>("root_timestamp")
                                .ok_or("Missing timeline root timestamp")?,
                        )?,
                        actor: row
                            .get::<Option<String>, _>("root_actor")
                            .ok_or("Missing timeline root actor")?,
                        event_type: row
                            .get::<Option<String>, _>("root_type")
                            .ok_or("Missing timeline root type")?,
                        topic: row
                            .get::<Option<String>, _>("root_topic")
                            .ok_or("Missing timeline root topic")?,
                        payload: payload
                            .as_object()
                            .cloned()
                            .ok_or("Timeline root payload must be a JSON object")?,
                    })
                })
                .transpose()?;
            items.push(super::SessionTimelineItem {
                earlier_omitted: false,
                entry_id: row.get("entry_id"),
                visible_at: DateTime::<Utc>::from_timestamp_micros(micros)
                    .ok_or("Invalid Session timeline timestamp")?,
                visible_at_micros: micros,
                root_turn_id: row.get("root_turn_id"),
                attempt_id: row.get("attempt_id"),
                display_kind: row.get("display_kind"),
                final_event: row.get("is_final"),
                event: Event {
                    id: row.get("id"),
                    sequence: u64::try_from(row.get::<i64, _>("event_sequence")).ok(),
                    timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: payload
                        .as_object()
                        .cloned()
                        .ok_or("Event payload must be a JSON object")?,
                },
                root_event,
                input_event: None,
            });
        }
        items.reverse();
        if let Some(first) = items.first_mut() {
            first.earlier_omitted = earlier_omitted;
        }
        Ok(items)
    }
}

#[async_trait::async_trait]
impl CognitiveClockStore for PostgresStore {
    async fn get_context_cognitive_clock(
        &self,
        context_id: &str,
    ) -> Result<ContextCognitiveClock, StoreError> {
        let row = sqlx::query(
            "SELECT tick, last_signal_batch_id, revision FROM context_cognitive_clocks WHERE context_id = $1",
        )
        .bind(context_id)
        .fetch_optional(&self.pool)
        .await?;
        match row {
            Some(row) => Ok(ContextCognitiveClock {
                context_id: context_id.to_string(),
                tick: u64::try_from(row.get::<i64, _>("tick"))?,
                last_signal_batch_id: row.get("last_signal_batch_id"),
                revision: u64::try_from(row.get::<i64, _>("revision"))?,
            }),
            None => Ok(ContextCognitiveClock {
                context_id: context_id.to_string(),
                tick: 0,
                last_signal_batch_id: None,
                revision: 0,
            }),
        }
    }
}

fn push_postgres_recall_residency_exclusions<'a>(
    query: &mut QueryBuilder<'a, Postgres>,
    request: &'a RecallDocumentSearchRequest,
) {
    if !request.excluded_event_ids.is_empty() {
        query.push(" AND NOT (d.document_kind = 'event' AND d.document_id IN (");
        {
            let mut separated = query.separated(", ");
            for id in &request.excluded_event_ids {
                separated.push_bind(id);
            }
        }
        query.push("))");
    }
    if !request.excluded_frame_ids.is_empty() {
        query.push(" AND NOT (d.document_kind = 'frame' AND d.document_id IN (");
        {
            let mut separated = query.separated(", ");
            for id in &request.excluded_frame_ids {
                separated.push_bind(id);
            }
        }
        query.push("))");
    }
}

fn push_postgres_recall_visibility_boundary<'a>(
    query: &mut QueryBuilder<'a, Postgres>,
    request: &'a RecallDocumentSearchRequest,
) -> Result<(), StoreError> {
    match (request.through_sequence, request.through_mind_version) {
        (Some(event_sequence), Some(mind_version)) => {
            query.push(" AND ((d.document_kind = 'event' AND d.updated_sequence <= ");
            query.push_bind(i64::try_from(event_sequence)?);
            query.push(") OR (d.document_kind = 'frame' AND d.updated_sequence <= ");
            query.push_bind(i64::try_from(mind_version)?);
            query.push("))");
        }
        (Some(event_sequence), None) => {
            query.push(" AND (d.document_kind <> 'event' OR d.updated_sequence <= ");
            query.push_bind(i64::try_from(event_sequence)?);
            query.push(")");
        }
        (None, Some(mind_version)) => {
            query.push(" AND (d.document_kind <> 'frame' OR d.updated_sequence <= ");
            query.push_bind(i64::try_from(mind_version)?);
            query.push(")");
        }
        (None, None) => {}
    }
    if let Some(snapshot) = &request.event_visibility_snapshot {
        query.push(
            " AND (d.document_kind <> 'event' OR (e.id IS NOT NULL AND pg_visible_in_snapshot((e.xmin::text)::xid8, CAST(",
        );
        query.push_bind(snapshot);
        query.push(" AS pg_snapshot))))");
    }
    Ok(())
}

#[async_trait::async_trait]
impl RecallProjectionStore for PostgresStore {
    async fn recall_index_capability(&self) -> Result<RecallIndexCapability, StoreError> {
        postgres_recall_capability(&self.pool).await
    }

    async fn search_recall_documents(
        &self,
        context_id: &str,
        normalized_query: &str,
        limit: usize,
    ) -> Result<Vec<RecallSearchHit>, StoreError> {
        self.query_recall_documents(RecallDocumentSearchRequest {
            context_id: context_id.to_string(),
            normalized_query: Some(normalized_query.to_string()),
            start_time: None,
            end_time: None,
            before_sequence: None,
            through_sequence: None,
            through_mind_version: None,
            event_visibility_snapshot: None,
            excluded_event_ids: Vec::new(),
            excluded_frame_ids: Vec::new(),
            limit,
        })
        .await
    }

    async fn query_recall_documents(
        &self,
        request: RecallDocumentSearchRequest,
    ) -> Result<Vec<RecallSearchHit>, StoreError> {
        if request
            .start_time
            .zip(request.end_time)
            .is_some_and(|(start, end)| start >= end)
        {
            return Err("Recall start_time 必须早于 end_time".into());
        }
        let limit = request.limit.clamp(1, 100);
        let candidate_limit = (limit.saturating_mul(8)).clamp(64, 512);
        let capability = postgres_recall_capability(&self.pool).await?;
        // The index stores Runtime-segmented terms, so the query is segmented
        // the same way and matched whole. A quoted query asks for adjacency;
        // ordinary queries use web-search OR syntax to build a broad candidate
        // set, followed by backend-independent coverage ranking.
        let normalized_query = request
            .normalized_query
            .as_deref()
            .map(str::trim)
            .filter(|query| !query.is_empty());
        let (requested, phrase) = normalized_query
            .map(crate::memory::recall_phrase_request)
            .unwrap_or(("", false));
        let terms = crate::memory::segment_recall_terms(requested);
        let mut seen = std::collections::HashSet::new();
        let distinct_terms = terms
            .iter()
            .filter(|term| seen.insert(term.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        let term_keys =
            crate::memory::lexical::recall_term_keys(distinct_terms.iter().map(String::as_str));
        let segmented_query = terms.join(" ");
        let chronological = request.start_time.is_some()
            || request.end_time.is_some()
            || request.before_sequence.is_some()
            || normalized_query.is_none();
        let start_time = request
            .start_time
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let end_time = request
            .end_time
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let rows = if capability.indexed && !terms.is_empty() {
            let mut query = QueryBuilder::<Postgres>::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired,
                          d.preview, d.searchable_text, "#,
            );
            query.push("d.updated_sequence, e.timestamp, CASE WHEN d.document_id = ");
            query.push_bind(normalized_query.unwrap_or_default());
            query.push(" THEN 1000000.0::double precision ELSE 1.0::double precision END AS score");
            query.push(
                r#" FROM recall_documents d
                   LEFT JOIN events e ON d.document_kind = 'event'
                    AND e.id = d.document_id AND e.context_id = d.context_id
                   WHERE d.context_id = "#,
            );
            query.push_bind(&request.context_id);
            query.push(" AND d.search_term_keys ");
            query.push(if phrase { " @> " } else { " && " });
            query.push_bind(&term_keys);
            if phrase {
                query.push(" AND strpos(' ' || d.searchable_text || ' ', ");
                query.push_bind(format!(" {segmented_query} "));
                query.push(") > 0");
            }
            if let Some(start_time) = &start_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp >= ");
                query.push_bind(start_time);
            }
            if let Some(end_time) = &end_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp < ");
                query.push_bind(end_time);
            }
            if let Some(before_sequence) = request.before_sequence {
                query.push(" AND d.updated_sequence < ");
                query.push_bind(i64::try_from(before_sequence)?);
            }
            push_postgres_recall_visibility_boundary(&mut query, &request)?;
            push_postgres_recall_residency_exclusions(&mut query, &request);
            if chronological {
                query.push(" ORDER BY d.updated_sequence DESC, d.document_id ASC");
            } else {
                query.push(" ORDER BY (d.document_id = ");
                query.push_bind(normalized_query.unwrap_or_default());
                query.push(") DESC, d.updated_sequence DESC, d.document_id ASC");
            }
            query.push(" LIMIT ");
            query.push_bind(i64::try_from(candidate_limit)?);
            query.build().fetch_all(&self.pool).await?
        } else if normalized_query.is_none() {
            let mut query = QueryBuilder::<Postgres>::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired,
                          d.preview, d.searchable_text, d.updated_sequence, e.timestamp,
                          1.0::double precision AS score
                   FROM recall_documents d
                   JOIN events e ON e.id = d.document_id AND e.context_id = d.context_id
                   WHERE d.context_id = "#,
            );
            query.push_bind(&request.context_id);
            query.push(" AND d.document_kind = 'event'");
            if let Some(start_time) = &start_time {
                query.push(" AND e.timestamp >= ");
                query.push_bind(start_time);
            }
            if let Some(end_time) = &end_time {
                query.push(" AND e.timestamp < ");
                query.push_bind(end_time);
            }
            if let Some(before_sequence) = request.before_sequence {
                query.push(" AND d.updated_sequence < ");
                query.push_bind(i64::try_from(before_sequence)?);
            }
            push_postgres_recall_visibility_boundary(&mut query, &request)?;
            push_postgres_recall_residency_exclusions(&mut query, &request);
            query.push(" ORDER BY d.updated_sequence DESC, d.document_id ASC LIMIT ");
            query.push_bind(i64::try_from(limit)?);
            query.build().fetch_all(&self.pool).await?
        } else {
            let normalized_query = normalized_query.unwrap_or_default();
            let mut query = QueryBuilder::<Postgres>::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired, d.preview,
                          d.searchable_text, d.updated_sequence, e.timestamp,
                          CASE WHEN d.document_id = "#,
            );
            query.push_bind(normalized_query);
            query.push(
                r#" THEN 1000000.0 ELSE 1.0::double precision END AS score
                   FROM recall_documents d
                   LEFT JOIN events e ON d.document_kind = 'event'
                    AND e.id = d.document_id AND e.context_id = d.context_id
                   WHERE d.context_id = "#,
            );
            query.push_bind(&request.context_id);
            query.push(" AND d.document_id = ");
            query.push_bind(normalized_query);
            if let Some(start_time) = &start_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp >= ");
                query.push_bind(start_time);
            }
            if let Some(end_time) = &end_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp < ");
                query.push_bind(end_time);
            }
            if let Some(before_sequence) = request.before_sequence {
                query.push(" AND d.updated_sequence < ");
                query.push_bind(i64::try_from(before_sequence)?);
            }
            push_postgres_recall_visibility_boundary(&mut query, &request)?;
            push_postgres_recall_residency_exclusions(&mut query, &request);
            query.push(" ORDER BY d.updated_sequence DESC, d.document_id ASC LIMIT ");
            query.push_bind(i64::try_from(limit)?);
            query.build().fetch_all(&self.pool).await?
        };
        let candidates = rows
            .into_iter()
            .map(|row| {
                let searchable_text = row.get::<String, _>("searchable_text");
                Ok(crate::memory::RecallSearchCandidate {
                    searchable_text: searchable_text.clone(),
                    hit: RecallSearchHit {
                        document_kind: pg_recall_kind(&row.get::<String, _>("document_kind"))?,
                        document_id: row.get("document_id"),
                        revision: u64::try_from(row.get::<i64, _>("revision"))?,
                        retired: row.get("retired"),
                        score: row.get("score"),
                        preview: if terms.is_empty() {
                            row.get("preview")
                        } else {
                            crate::memory::recall_match_preview(
                                &searchable_text,
                                &terms,
                                &row.get::<String, _>("preview"),
                            )
                        },
                        updated_sequence: u64::try_from(row.get::<i64, _>("updated_sequence"))?,
                        occurred_at: row
                            .get::<Option<String>, _>("timestamp")
                            .map(|timestamp| parse_time(&timestamp))
                            .transpose()?,
                    },
                })
            })
            .collect::<Result<Vec<_>, StoreError>>()?;
        let mut matches = crate::memory::rank_recall_candidates(
            candidates,
            &terms,
            phrase,
            normalized_query.unwrap_or_default(),
            if chronological {
                candidate_limit
            } else {
                limit
            },
        );
        if chronological {
            matches.sort_by(|left, right| {
                right
                    .updated_sequence
                    .cmp(&left.updated_sequence)
                    .then_with(|| left.document_id.cmp(&right.document_id))
            });
            matches.truncate(limit);
        }
        Ok(matches)
    }

    async fn replace_recall_documents(
        &self,
        context_id: &str,
        documents: &[RecallDocument],
    ) -> Result<RecallIndexAudit, StoreError> {
        if documents
            .iter()
            .any(|document| document.context_id != context_id)
        {
            return Err("Recall rebuild document 属于错误的 Context".into());
        }
        let mut tx = self.pool.begin().await?;
        // The rebuild input was assembled before this transaction. Preserve
        // transactional Outbox intents committed after that snapshot so the
        // derived index converges to current Event/Mind state. Reapplying an
        // older intent is safe because document sequence and Outbox generation
        // fencing reject stale overwrites.
        sqlx::query("DELETE FROM recall_documents WHERE context_id = $1")
            .bind(context_id)
            .execute(&mut *tx)
            .await?;
        for document in documents {
            upsert_recall_document_in_tx(&mut tx, document).await?;
        }
        tx.commit().await?;
        self.inspect_recall_index(context_id).await
    }

    async fn inspect_recall_index(&self, context_id: &str) -> Result<RecallIndexAudit, StoreError> {
        let rows = sqlx::query(
            r#"SELECT document_kind, COUNT(*) AS count
               FROM recall_documents WHERE context_id = $1 GROUP BY document_kind"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        let mut event_documents = 0;
        let mut frame_documents = 0;
        for row in rows {
            match row.get::<String, _>("document_kind").as_str() {
                "event" => event_documents = u64::try_from(row.get::<i64, _>("count"))?,
                "frame" => frame_documents = u64::try_from(row.get::<i64, _>("count"))?,
                _ => {}
            }
        }
        Ok(RecallIndexAudit {
            context_id: context_id.to_string(),
            capability: postgres_recall_capability(&self.pool).await?,
            event_documents,
            frame_documents,
        })
    }

    async fn project_recall_outbox_batch(
        &self,
        worker_id: &str,
        limit: usize,
    ) -> Result<RecallProjectionBatch, StoreError> {
        let claims = claim_pg_recall_outbox(&self.pool, worker_id, limit).await?;
        let mut result = RecallProjectionBatch {
            claimed: claims.len(),
            ..RecallProjectionBatch::default()
        };
        for claim in claims {
            match materialize_pg_recall_claim(&self.pool, &claim).await {
                Ok(document) => {
                    let mut tx = self.pool.begin().await?;
                    if finish_pg_recall_claim(&mut tx, &claim, document.as_ref()).await? {
                        if document.is_some() {
                            result.projected += 1;
                        } else {
                            result.skipped += 1;
                        }
                    } else {
                        result.skipped += 1;
                    }
                    tx.commit().await?;
                }
                Err(error) => {
                    let attempts = sqlx::query_scalar::<_, i64>(
                        r#"SELECT attempts FROM recall_projection_outbox
                           WHERE context_id = $1 AND document_kind = $2 AND document_id = $3
                             AND generation = $4 AND claimed_by = $5"#,
                    )
                    .bind(&claim.context_id)
                    .bind(claim.document_kind.as_str())
                    .bind(&claim.document_id)
                    .bind(i64::try_from(claim.generation)?)
                    .bind(&claim.claim_token)
                    .fetch_optional(&self.pool)
                    .await?
                    .unwrap_or(0);
                    let now = Utc::now();
                    let backoff_secs = 1_i64 << u32::try_from(attempts.clamp(0, 6))?;
                    sqlx::query(
                        r#"UPDATE recall_projection_outbox
                           SET status = 'pending', attempts = attempts + 1,
                               available_at = $1, claimed_by = NULL, claim_expires_at = NULL,
                               last_error = $2, updated_at = $3
                           WHERE context_id = $4 AND document_kind = $5 AND document_id = $6
                             AND generation = $7 AND claimed_by = $8"#,
                    )
                    .bind(
                        (now + chrono::Duration::seconds(backoff_secs))
                            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
                    )
                    .bind(error.to_string())
                    .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
                    .bind(&claim.context_id)
                    .bind(claim.document_kind.as_str())
                    .bind(&claim.document_id)
                    .bind(i64::try_from(claim.generation)?)
                    .bind(&claim.claim_token)
                    .execute(&self.pool)
                    .await?;
                    result.failed += 1;
                }
            }
        }
        Ok(result)
    }
}

const OBJECTIVE_SELECT: &str = r#"SELECT model_alias, reasoning_effort, id, agent_id, context_id,
    coordinator_session_id, delivery_session_id, parent_objective_id, source_event_id,
    initiating_principal_id, stated_objective, revision, generation, status, status_reason, wait_condition_json, completion_intent_json, active_evaluation_id,
    evaluation_lease_expires_at, continuation_sequence, token_budget, tokens_used,
    time_used_seconds, created_at, updated_at
    FROM objectives"#;

pub(super) async fn validate_new_objective(
    store: &PostgresStore,
    objective: &NewObjective,
) -> Result<(String, Option<i64>), StoreError> {
    let stated_objective = validate_stated_objective(&objective.stated_objective)?.to_string();
    let context_agent =
        sqlx::query_scalar::<_, String>("SELECT agent_id FROM cognitive_contexts WHERE id = $1")
            .bind(&objective.context_id)
            .fetch_optional(&store.pool)
            .await?
            .ok_or_else(|| format!("Objective Context '{}' 不存在", objective.context_id))?;
    let coordinator = sqlx::query("SELECT agent_id, context_id FROM sessions WHERE id = $1")
        .bind(&objective.coordinator_session_id)
        .fetch_optional(&store.pool)
        .await?
        .ok_or_else(|| {
            format!(
                "Objective 协调 Session '{}' 不存在",
                objective.coordinator_session_id
            )
        })?;
    let delivery = sqlx::query("SELECT agent_id, context_id FROM sessions WHERE id = $1")
        .bind(&objective.delivery_session_id)
        .fetch_optional(&store.pool)
        .await?
        .ok_or_else(|| {
            format!(
                "Objective 交付 Session '{}' 不存在",
                objective.delivery_session_id
            )
        })?;
    if context_agent != objective.agent_id
        || coordinator.get::<String, _>("agent_id") != objective.agent_id
        || delivery.get::<String, _>("agent_id") != objective.agent_id
        || coordinator.get::<String, _>("context_id") != objective.context_id
        || delivery.get::<String, _>("context_id") != objective.context_id
    {
        return Err("Objective 的 Agent/Context/Session 路由不一致".into());
    }
    if let Some(parent_id) = objective.parent_objective_id.as_deref() {
        let parent_agent =
            sqlx::query_scalar::<_, String>("SELECT agent_id FROM objectives WHERE id = $1")
                .bind(parent_id)
                .fetch_optional(&store.pool)
                .await?
                .ok_or_else(|| format!("父 Objective '{parent_id}' 不存在"))?;
        if parent_agent != objective.agent_id {
            return Err(format!(
                "父 Objective '{parent_id}' 属于 Agent '{parent_agent}'，不能挂到 Agent '{}'",
                objective.agent_id
            )
            .into());
        }
    }
    Ok((
        stated_objective,
        objective.token_budget.map(i64::try_from).transpose()?,
    ))
}

pub(super) async fn insert_new_objective_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    objective: &NewObjective,
    stated_objective: &str,
    token_budget: Option<i64>,
) -> Result<(), StoreError> {
    let now = now_text();
    sqlx::query(
        r#"INSERT INTO objectives
           (model_alias, reasoning_effort, id, agent_id, context_id, coordinator_session_id, delivery_session_id,
            parent_objective_id, source_event_id, initiating_principal_id, stated_objective, revision, status,
            wait_condition_json, active_evaluation_id, evaluation_lease_expires_at,
            continuation_sequence, token_budget, tokens_used, time_used_seconds,
            created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, 'active',
                   NULL, NULL, NULL, 0, $12, 0, 0, $13, $13)"#,
    )
    .bind(&objective.model_alias)
    .bind(&objective.reasoning_effort)
    .bind(&objective.id)
    .bind(&objective.agent_id)
    .bind(&objective.context_id)
    .bind(&objective.coordinator_session_id)
    .bind(&objective.delivery_session_id)
    .bind(&objective.parent_objective_id)
    .bind(&objective.source_event_id)
    .bind(&objective.initiating_principal_id)
    .bind(stated_objective)
    .bind(token_budget)
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn objective_wait_dependency_generation_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    kind: SchedulerDependencyKind,
    dependency_id: &str,
    fallback_generation: u64,
) -> Result<u64, StoreError> {
    if kind != SchedulerDependencyKind::ThreadGroup {
        return Ok(fallback_generation.max(1));
    }
    let generation =
        sqlx::query_scalar::<_, i64>("SELECT generation FROM thread_groups WHERE id = $1")
            .bind(dependency_id)
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or(1);
    Ok(u64::try_from(generation)?)
}

async fn insert_objective_wait_dependency_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    objective_id: &str,
    objective_generation: u64,
    wait: &ObjectiveWaitCondition,
    fallback_dependency_generation: u64,
    now: &str,
    provenance: ObjectiveWaitProvenance<'_>,
) -> Result<(), StoreError> {
    let (kind, dependency_id) = objective_wait_dependency_key(wait);
    let dependency_generation = objective_wait_dependency_generation_in_tx(
        tx,
        kind,
        &dependency_id,
        fallback_dependency_generation,
    )
    .await?;
    let id = stable_scheduler_dependency_id(
        SchedulerDependencyOwnerKind::Objective,
        objective_id,
        objective_generation,
        kind,
        &dependency_id,
        dependency_generation,
    );
    sqlx::query(
        r#"INSERT INTO scheduler_dependencies
           (id, owner_kind, owner_id, owner_generation,
            dependency_kind, dependency_id, dependency_generation,
            required, status, metadata_json, created_at, updated_at)
           VALUES ($1, 'objective', $2, $3, $4, $5, $6,
                   TRUE, 'pending', $7, $8, $8)
           ON CONFLICT(id) DO NOTHING"#,
    )
    .bind(id)
    .bind(objective_id)
    .bind(i64::try_from(objective_generation)?)
    .bind(kind.as_str())
    .bind(dependency_id)
    .bind(i64::try_from(dependency_generation)?)
    .bind(serde_json::json!({"source": provenance.source, "wait": wait, "cause_event_id": provenance.cause_event_id}))
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn cancel_objective_wait_dependencies_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    objective_id: &str,
    objective_generation: u64,
    now: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        r#"UPDATE scheduler_dependencies
           SET status = 'cancelled', updated_at = $1
           WHERE owner_kind = 'objective' AND owner_id = $2
             AND owner_generation = $3 AND status = 'pending'"#,
    )
    .bind(now)
    .bind(objective_id)
    .bind(i64::try_from(objective_generation)?)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[async_trait::async_trait]
impl ObjectiveStore for PostgresStore {
    async fn count_context_objectives_by_status(
        &self,
        context_id: &str,
    ) -> Result<std::collections::BTreeMap<String, u64>, Box<dyn std::error::Error + Send + Sync>>
    {
        let mut query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
            "SELECT status,COUNT(*) AS count FROM objectives WHERE context_id=",
        );
        query.push_bind(context_id).push(" GROUP BY status LIMIT 7");
        let rows = query.build().fetch_all(&self.pool).await?;
        if rows.len() > 6
            || rows.iter().any(|row| {
                !matches!(
                    row.get::<String, _>("status").as_str(),
                    "active" | "paused" | "blocked" | "completed" | "cancelled" | "failed"
                )
            })
        {
            return Err("Objective status aggregate contains an invalid status".into());
        }
        rows.iter()
            .map(|row| {
                Ok((
                    row.get::<String, _>("status"),
                    u64::try_from(row.get::<i64, _>("count"))?,
                ))
            })
            .collect()
    }

    async fn create_objective(
        &self,
        objective: NewObjective,
    ) -> Result<ObjectiveRecord, StoreError> {
        let (stated_objective, token_budget) = validate_new_objective(self, &objective).await?;
        let mut tx = self.pool.begin().await?;
        insert_new_objective_in_tx(&mut tx, &objective, &stated_objective, token_budget).await?;
        tx.commit().await?;
        self.get_objective(&objective.id)
            .await?
            .ok_or_else(|| "Objective 创建后无法读取".into())
    }

    async fn create_objective_with_events(
        &self,
        objective: NewObjective,
        events: Vec<Event>,
    ) -> Result<ObjectiveRecord, StoreError> {
        let (stated_objective, token_budget) = validate_new_objective(self, &objective).await?;
        let mut tx = self.pool.begin().await?;
        insert_new_objective_in_tx(&mut tx, &objective, &stated_objective, token_budget).await?;
        for event in &events {
            append_event_in_tx(&mut tx, event).await?;
        }
        tx.commit().await?;
        self.get_objective(&objective.id)
            .await?
            .ok_or_else(|| "Objective 与初始化事件提交后无法读取".into())
    }

    async fn get_objective_preview(
        &self,
        id: &str,
    ) -> Result<Option<ObjectiveRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut q = sqlx::QueryBuilder::<sqlx::Postgres>::new("SELECT ");
        q.push(crate::memory::activity_page::metadata_columns(
            crate::memory::activity_page::ActivityCollection::Objectives,
            true,
        ))
        .push(" FROM objectives source WHERE source.id=")
        .push_bind(id.to_owned());
        q.build()
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(objective_from_row)
            .transpose()
    }
    async fn get_objective(&self, id: &str) -> Result<Option<ObjectiveRecord>, StoreError> {
        sqlx::query(&format!("{OBJECTIVE_SELECT} WHERE id = $1"))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(objective_from_row)
            .transpose()
    }

    async fn list_objectives_by_ids(
        &self,
        context_id: &str,
        objective_ids: &[String],
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let mut records = Vec::new();
        for objective_ids in objective_ids.chunks(500) {
            let mut query = QueryBuilder::<Postgres>::new(OBJECTIVE_SELECT);
            query.push(" WHERE context_id = ").push_bind(context_id);
            query.push(" AND id IN (");
            {
                let mut values = query.separated(", ");
                for objective_id in objective_ids {
                    values.push_bind(objective_id);
                }
            }
            query.push(") ORDER BY updated_at DESC, id");
            records.extend(
                query
                    .build()
                    .fetch_all(&self.pool)
                    .await?
                    .iter()
                    .map(objective_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        records.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records)
    }

    async fn list_context_objectives(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let sql = if include_terminal {
            format!("{OBJECTIVE_SELECT} WHERE context_id = $1 ORDER BY updated_at DESC")
        } else {
            format!(
                "{OBJECTIVE_SELECT} WHERE context_id = $1 AND status IN ('active', 'paused', 'blocked') ORDER BY updated_at DESC"
            )
        };
        let rows = sqlx::query(&sql)
            .bind(context_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_session_objectives(
        &self,
        context_id: &str,
        session_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let lifecycle = if include_terminal {
            ""
        } else {
            " AND status IN ('active', 'paused', 'blocked')"
        };
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE context_id = $1 AND (coordinator_session_id = $2 OR delivery_session_id = $2){lifecycle} ORDER BY updated_at DESC"
        ))
        .bind(context_id)
        .bind(session_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_context_objectives_bounded(
        &self,
        context_id: &str,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let predicate = if include_terminal {
            "context_id = $1"
        } else {
            "context_id = $1 AND status IN ('active', 'paused', 'blocked')"
        };
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE {predicate} ORDER BY updated_at DESC, id LIMIT $2"
        ))
        .bind(context_id)
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn count_context_objective_readiness(
        &self,
        context_id: &str,
        now: DateTime<Utc>,
    ) -> Result<ObjectiveReadinessCounts, StoreError> {
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let row = sqlx::query(
            r#"SELECT
                 COUNT(*) AS live_objectives,
                 COALESCE(SUM(CASE WHEN objective.status = 'active'
                   AND NOT (
                     objective.active_evaluation_id IS NOT NULL
                     AND (objective.evaluation_lease_expires_at IS NULL
                       OR objective.evaluation_lease_expires_at > $1)
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM scheduler_dependencies dependency
                     WHERE dependency.owner_kind = 'objective'
                       AND dependency.owner_id = objective.id
                       AND dependency.owner_generation = objective.generation
                       AND dependency.required = TRUE
                       AND dependency.status = 'pending'
                   ) THEN 1 ELSE 0 END), 0) AS runnable_objectives,
                 COALESCE(SUM(CASE WHEN objective.status = 'active' AND (
                   (objective.active_evaluation_id IS NOT NULL
                    AND (objective.evaluation_lease_expires_at IS NULL
                      OR objective.evaluation_lease_expires_at > $1))
                   OR EXISTS (
                     SELECT 1 FROM scheduler_dependencies dependency
                     WHERE dependency.owner_kind = 'objective'
                       AND dependency.owner_id = objective.id
                       AND dependency.owner_generation = objective.generation
                       AND dependency.required = TRUE
                       AND dependency.status = 'pending'
                   )
                 ) THEN 1 ELSE 0 END), 0) AS waiting_objectives
               FROM objectives objective
               WHERE objective.context_id = $2
                 AND objective.status IN ('active', 'paused', 'blocked')"#,
        )
        .bind(now)
        .bind(context_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(ObjectiveReadinessCounts {
            live_objectives: usize::try_from(row.get::<i64, _>("live_objectives"))?,
            runnable_objectives: usize::try_from(row.get::<i64, _>("runnable_objectives"))?,
            waiting_objectives: usize::try_from(row.get::<i64, _>("waiting_objectives"))?,
        })
    }

    async fn list_recoverable_objectives(&self) -> Result<Vec<ObjectiveRecord>, StoreError> {
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL ORDER BY updated_at"
        ))
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_recoverable_objectives_bounded(
        &self,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(&format!(
            "{OBJECTIVE_SELECT} WHERE status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL ORDER BY updated_at DESC LIMIT $1"
        ))
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(objective_from_row).collect()
    }

    async fn list_recoverable_objectives_for_contexts(
        &self,
        context_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if context_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut query: QueryBuilder<'_, Postgres> = QueryBuilder::new(OBJECTIVE_SELECT);
        query.push(
            " WHERE (status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL) AND context_id IN (",
        );
        let mut separated = query.separated(", ");
        for context_id in context_ids {
            separated.push_bind(context_id);
        }
        separated.push_unseparated(") ORDER BY updated_at DESC, id LIMIT ");
        query.push_bind(i64::try_from(limit)?);
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(objective_from_row)
            .collect()
    }

    async fn list_recoverable_objectives_page(
        &self,
        after: Option<&ObjectiveRecoveryCursor>,
        limit: usize,
    ) -> Result<Vec<ObjectiveRecord>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut query: QueryBuilder<'_, Postgres> = QueryBuilder::new(OBJECTIVE_SELECT);
        query.push(
            " WHERE (status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL)",
        );
        if let Some(after) = after {
            let created_at = after
                .created_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            query
                .push(" AND (created_at > ")
                .push_bind(created_at.clone())
                .push(" OR (created_at = ")
                .push_bind(created_at)
                .push(" AND id > ")
                .push_bind(after.id.clone())
                .push("))");
        }
        query
            .push(" ORDER BY created_at, id LIMIT ")
            .push_bind(i64::try_from(limit)?);
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(objective_from_row)
            .collect()
    }

    async fn edit_objective(
        &self,
        id: &str,
        expected_revision: u64,
        stated_objective: &str,
    ) -> Result<ObjectiveMutation, StoreError> {
        let stated_objective = validate_stated_objective(stated_objective)?;
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        if current.status.is_terminal() {
            return Err(format!("终态 Objective '{id}' 不能再修改目标").into());
        }
        let result = sqlx::query(
            r#"UPDATE objectives SET stated_objective = $1,
               completion_intent_json = NULL,
               revision = revision + 1, updated_at = $2
               WHERE id = $3 AND revision = $4"#,
        )
        .bind(stated_objective)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective 更新后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn amend_objective_with_signal(
        &self,
        id: &str,
        expected_revision: u64,
        stated_objective: &str,
        event: &Event,
        thread: &NewThread,
    ) -> Result<ObjectiveMutation, StoreError> {
        let stated_objective = validate_stated_objective(stated_objective)?;
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        if current.status.is_terminal() {
            return Err(format!("终态 Objective '{id}' 不能再修改目标").into());
        }
        let expected_root =
            crate::memory::objective_primary_execution_root_id(id, current.generation);
        if event.payload.get("context_id").and_then(JsonValue::as_str)
            != Some(current.context_id.as_str())
            || event.payload.get("session_id").and_then(JsonValue::as_str)
                != Some(current.coordinator_session_id.as_str())
            || event
                .payload
                .get("objective_id")
                .and_then(JsonValue::as_str)
                != Some(id)
            || event
                .payload
                .get("objective_generation")
                .and_then(JsonValue::as_u64)
                != Some(current.generation)
            || event
                .payload
                .get("objective_revision")
                .and_then(JsonValue::as_u64)
                != Some(expected_revision.saturating_add(1))
            || event
                .payload
                .get("root_turn_id")
                .and_then(JsonValue::as_str)
                != Some(expected_root.as_str())
            || thread.root_turn_id != expected_root
            || thread.context_id != current.context_id
            || thread.session_id != current.coordinator_session_id
        {
            return Err(format!("Objective '{id}' amendment Event 路由不一致").into());
        }
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE objectives SET stated_objective = $1,
               completion_intent_json = NULL,
               revision = revision + 1, updated_at = $2
               WHERE id = $3 AND revision = $4
                 AND status NOT IN ('completed', 'failed', 'cancelled')"#,
        )
        .bind(stated_objective)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(match self.get_objective(id).await? {
                Some(current) => ObjectiveMutation::Conflict { current },
                None => ObjectiveMutation::NotFound,
            });
        }
        let thread = thread::ensure_thread_in_tx(&mut tx, thread).await?;
        append_event_in_tx(&mut tx, event).await?;
        append_direct_thread_signal_in_tx(&mut tx, event, &thread.id).await?;
        tx.commit().await?;
        Ok(ObjectiveMutation::Updated(
            self.get_objective(id)
                .await?
                .ok_or("Objective amendment + Signal 提交后无法读取")?,
        ))
    }

    async fn update_objective_state(
        &self,
        id: &str,
        expected_revision: u64,
        status: ObjectiveStatus,
        wait_condition: Option<ObjectiveWaitCondition>,
        reason: Option<&str>,
        cause_event_id: Option<&str>,
    ) -> Result<ObjectiveMutation, StoreError> {
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        if !current.status.can_transition_to(status) {
            return Err(format!(
                "Objective '{id}' 不允许从 '{}' 迁移到 '{}'",
                current.status.as_str(),
                status.as_str()
            )
            .into());
        }
        if status != ObjectiveStatus::Active && wait_condition.is_some() {
            return Err("只有 active Objective 可以携带等待条件".into());
        }
        let wait_condition_json = wait_condition
            .as_ref()
            .map(serde_json::to_value)
            .transpose()?;
        let resume_new_generation =
            current.status != ObjectiveStatus::Active && status == ObjectiveStatus::Active;
        let next_generation = current.generation + u64::from(resume_new_generation);
        let mut wait_changed = resume_new_generation
            || current.status != status
            || current.wait_condition != wait_condition;
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE objectives
               SET status = $1, status_reason = $2, wait_condition_json = $3,
                   completion_intent_json = NULL,
                   generation = generation + $4,
                   revision = revision + 1, updated_at = $5
               WHERE id = $6 AND revision = $7"#,
        )
        .bind(status.as_str())
        .bind(reason)
        .bind(wait_condition_json)
        .bind(if resume_new_generation { 1_i64 } else { 0_i64 })
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 1 {
            // The Objective row lock held by the successful CAS serializes
            // cause replacement with other state transitions.
            if !wait_changed
                && status == ObjectiveStatus::Active
                && matches!(
                    wait_condition,
                    Some(ObjectiveWaitCondition::ResourceAvailable { .. })
                )
            {
                if let Some(wait) = wait_condition.as_ref() {
                    let (kind, dependency_id) = objective_wait_dependency_key(wait);
                    let metadata: Option<serde_json::Value> = sqlx::query_scalar(
                        "SELECT metadata_json FROM scheduler_dependencies WHERE owner_kind = 'objective' AND owner_id = $1 AND owner_generation = $2 AND dependency_kind = $3 AND dependency_id = $4 AND required = TRUE AND status = 'pending' ORDER BY dependency_generation DESC LIMIT 1",
                    ).bind(id).bind(i64::try_from(current.generation)?)
                        .bind(kind.as_str()).bind(dependency_id).fetch_optional(&mut *tx).await?;
                    wait_changed = metadata
                        .as_ref()
                        .and_then(|value| value.get("cause_event_id"))
                        .and_then(serde_json::Value::as_str)
                        != cause_event_id;
                }
            }
            if status != ObjectiveStatus::Active {
                sqlx::query(
                    r#"UPDATE schedules
                       SET status = 'cancelled', revision = revision + 1, updated_at = $1
                       WHERE status IN ('queued', 'paused')
                         AND thread_id IN (
                           SELECT id FROM threads
                           WHERE supervisor_kind = 'objective'
                             AND supervisor_id = $2
                             AND supervision_generation = $3
                         )"#,
                )
                .bind(&now)
                .bind(id)
                .bind(i64::try_from(current.generation)?)
                .execute(&mut *tx)
                .await?;
            }
            if wait_changed
                && !(status == ObjectiveStatus::Active
                    && !resume_new_generation
                    && user_input::has_pending_question(&mut tx, id, current.generation).await?)
                && !(status == ObjectiveStatus::Active
                    && user_input::is_consumed_reply_in_tx(
                        &mut tx,
                        id,
                        current.generation,
                        cause_event_id,
                    )
                    .await?)
            {
                cancel_objective_wait_dependencies_in_tx(&mut tx, id, current.generation, &now)
                    .await?;
                if status != ObjectiveStatus::Paused {
                    user_input::cancel_objective_questions(&mut tx, id, current.generation, &now)
                        .await?;
                }
            }
            if wait_changed && status == ObjectiveStatus::Active {
                if let Some(wait) = wait_condition.as_ref() {
                    insert_objective_wait_dependency_in_tx(
                        &mut tx,
                        id,
                        next_generation,
                        wait,
                        expected_revision + 1,
                        &now,
                        ObjectiveWaitProvenance {
                            source: "objective_state_transition",
                            cause_event_id,
                        },
                    )
                    .await?;
                }
            }
            tx.commit().await?;
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective 状态更新后无法读取")?,
            ));
        }
        tx.rollback().await?;
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn prepare_objective_completion(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        activation_id: &str,
        reason: &str,
        evidence_refs: &[String],
    ) -> Result<ObjectiveMutation, StoreError> {
        let evaluation_id = evaluation_id.trim();
        let activation_id = activation_id.trim();
        let reason = reason.trim();
        if evaluation_id.is_empty() || activation_id.is_empty() || reason.is_empty() {
            return Err("Objective 完成意图必须包含 Evaluation、Activation 与原因".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        let same_intent = current.completion_intent.as_ref().is_some_and(|intent| {
            intent.evaluation_id == evaluation_id
                && intent.activation_id == activation_id
                && intent.reason == reason
                && intent.evidence_refs == evidence_refs
        });
        if same_intent {
            return Ok(ObjectiveMutation::Updated(current));
        }
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.wait_condition.is_some()
            || current.active_evaluation_id.as_deref() != Some(evaluation_id)
            || current.completion_intent.is_some()
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let intent = ObjectiveCompletionIntent {
            evaluation_id: evaluation_id.to_string(),
            activation_id: activation_id.to_string(),
            reason: reason.to_string(),
            evidence_refs: evidence_refs.to_vec(),
            requested_at: Utc::now(),
        };
        let result = sqlx::query(
            r#"UPDATE objectives
               SET completion_intent_json = $1, revision = revision + 1, updated_at = $2
               WHERE id = $3 AND revision = $4 AND status = 'active'
                 AND wait_condition_json IS NULL AND completion_intent_json IS NULL
                 AND active_evaluation_id = $5"#,
        )
        .bind(serde_json::to_value(&intent)?)
        .bind(
            intent
                .requested_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective 完成意图提交后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn get_objective_approval_wait(
        &self,
        objective_id: &str,
    ) -> Result<Option<ObjectiveApprovalWait>, Box<dyn std::error::Error + Send + Sync>> {
        self.objective_approval_wait(objective_id).await
    }

    async fn admit_objective_activation(
        &self,
        request: ObjectiveActivationAdmission,
    ) -> Result<ObjectiveMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.admit_approval_objective(request)
            .await
            .map_err(objective_approval_wait::ownership_error)
    }

    async fn claim_objective_evaluation(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() {
            return Err("Objective Evaluation ID 不能为空".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.completion_intent.is_some()
            || current
                .evaluation_lease_expires_at
                .is_some_and(|expires_at| expires_at > Utc::now())
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let now = now_text();
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = $1, evaluation_lease_expires_at = $2,
                   continuation_sequence = continuation_sequence + 1,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND status = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = objectives.generation
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                 )
                 AND (active_evaluation_id IS NULL OR evaluation_lease_expires_at <= $3)"#,
        )
        .bind(evaluation_id)
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 租约提交后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn claim_objective_interrupt_evaluation(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        pending_dependency_id: &str,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() || pending_dependency_id.trim().is_empty() {
            return Err("Objective interrupt claim 必须包含 Evaluation 与 dependency ID".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.completion_intent.is_some()
            || current
                .evaluation_lease_expires_at
                .is_some_and(|expires_at| expires_at > Utc::now())
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let now = now_text();
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = $1, evaluation_lease_expires_at = $2,
                   continuation_sequence = continuation_sequence + 1,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND status = 'active'
                 AND EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.id = $6
                     AND dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $7
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $7
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                     AND dependency.id <> $6
                 )
                 AND (active_evaluation_id IS NULL OR evaluation_lease_expires_at <= $3)"#,
        )
        .bind(evaluation_id)
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .bind(pending_dependency_id)
        .bind(i64::try_from(current.generation)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective interrupt Evaluation 租约提交后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn claim_objective_evaluation_with_signal(
        &self,
        id: &str,
        expected_revision: u64,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        event: &Event,
        thread: &NewThread,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() {
            return Err("Objective Evaluation ID 不能为空".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.revision != expected_revision
            || current.status != ObjectiveStatus::Active
            || current.completion_intent.is_some()
            || current
                .evaluation_lease_expires_at
                .is_some_and(|expires_at| expires_at > Utc::now())
        {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let event_context_id = event.payload.get("context_id").and_then(JsonValue::as_str);
        let event_session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
        let event_objective_id = event
            .payload
            .get("objective_id")
            .and_then(JsonValue::as_str);
        let event_evaluation_id = event
            .payload
            .get("objective_evaluation_id")
            .and_then(JsonValue::as_str);
        let event_root_turn_id = event
            .payload
            .get("root_turn_id")
            .and_then(JsonValue::as_str);
        if event_context_id != Some(current.context_id.as_str())
            || event_session_id != Some(current.coordinator_session_id.as_str())
            || event_objective_id != Some(id)
            || event_evaluation_id != Some(evaluation_id)
            || event_root_turn_id != Some(thread.root_turn_id.as_str())
        {
            return Err(format!("Objective '{id}' continuation Event 路由不一致").into());
        }
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = $1, evaluation_lease_expires_at = $2,
                   continuation_sequence = continuation_sequence + 1,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND status = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = objectives.generation
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM threads input_thread
                   JOIN thread_signals input ON input.thread_id = input_thread.id
                   WHERE input_thread.root_turn_id = $6
                     AND input.thread_generation = input_thread.generation
                     AND input_thread.status = 'open'
                     AND input.kind = 'chat/steering' AND input.status IN ('pending', 'claimed')
                 )
                 AND (active_evaluation_id IS NULL OR evaluation_lease_expires_at <= $3)"#,
        )
        .bind(evaluation_id)
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(expected_revision)?)
        .bind(&thread.root_turn_id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(match self.get_objective(id).await? {
                Some(current) => ObjectiveMutation::Conflict { current },
                None => ObjectiveMutation::NotFound,
            });
        }
        let thread = thread::ensure_thread_in_tx(&mut tx, thread).await?;
        append_event_in_tx(&mut tx, event).await?;
        append_direct_thread_signal_in_tx(&mut tx, event, &thread.id).await?;
        tx.commit().await?;
        Ok(ObjectiveMutation::Updated(
            self.get_objective(id)
                .await?
                .ok_or("Objective Evaluation + Signal 提交后无法读取")?,
        ))
    }

    async fn record_objective_evaluation_usage(
        &self,
        id: &str,
        evaluation_id: &str,
        prompt_tokens_used: u64,
    ) -> Result<ObjectiveMutation, StoreError> {
        let result = sqlx::query(
            r#"UPDATE objectives
               SET tokens_used = tokens_used + $1, updated_at = $2
               WHERE id = $3 AND status = 'active' AND active_evaluation_id = $4"#,
        )
        .bind(i64::try_from(prompt_tokens_used)?)
        .bind(now_text())
        .bind(id)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 记账后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn renew_objective_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() {
            return Err("Objective Evaluation ID 不能为空".into());
        }
        if lease_expires_at <= Utc::now() {
            return Err("Objective Evaluation 续租时间必须在未来".into());
        }
        let result = sqlx::query(
            r#"UPDATE objectives
               SET evaluation_lease_expires_at = $1, updated_at = $2
               WHERE id = $3 AND status = 'active' AND wait_condition_json IS NULL
                 AND active_evaluation_id = $4
                 AND NOT EXISTS (SELECT 1 FROM objective_approval_waits w WHERE w.objective_id = objectives.id)"#,
        )
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(now_text())
        .bind(id)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 续租后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn renew_objective_interrupt_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        lease_expires_at: DateTime<Utc>,
        pending_dependency_id: &str,
    ) -> Result<ObjectiveMutation, StoreError> {
        if evaluation_id.trim().is_empty() || pending_dependency_id.trim().is_empty() {
            return Err("Objective interrupt renew 必须包含 Evaluation 与 dependency ID".into());
        }
        if lease_expires_at <= Utc::now() {
            return Err("Objective Evaluation 续租时间必须在未来".into());
        }
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        let result = sqlx::query(
            r#"UPDATE objectives
               SET evaluation_lease_expires_at = $1, updated_at = $2
               WHERE id = $3 AND status = 'active' AND active_evaluation_id = $4
                 AND NOT EXISTS (SELECT 1 FROM objective_approval_waits w WHERE w.objective_id = objectives.id)
                 AND EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.id = $5
                     AND dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $6
                     AND dependency.owner_generation = objectives.generation
                     AND dependency.required = TRUE
                     AND (dependency.status = 'pending'
                          OR (dependency.status = 'satisfied' AND objectives.wait_condition_json IS NULL))
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies dependency
                   WHERE dependency.owner_kind = 'objective'
                     AND dependency.owner_id = objectives.id
                     AND dependency.owner_generation = $6
                     AND dependency.required = TRUE AND dependency.status = 'pending'
                     AND dependency.id <> $5
                 )"#,
        )
        .bind(lease_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(now_text())
        .bind(id)
        .bind(evaluation_id)
        .bind(pending_dependency_id)
        .bind(i64::try_from(current.generation)?)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective interrupt Evaluation 续租后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }

    async fn finish_objective_evaluation(
        &self,
        id: &str,
        evaluation_id: &str,
        tokens_used: u64,
        time_used_seconds: u64,
    ) -> Result<ObjectiveMutation, StoreError> {
        let Some(current) = self.get_objective(id).await? else {
            return Ok(ObjectiveMutation::NotFound);
        };
        if current.active_evaluation_id.as_deref() != Some(evaluation_id) {
            return Ok(ObjectiveMutation::Conflict { current });
        }
        let result = sqlx::query(
            r#"UPDATE objectives
               SET active_evaluation_id = NULL, evaluation_lease_expires_at = NULL,
                   completion_intent_json = NULL,
                   tokens_used = tokens_used + $1,
                   time_used_seconds = time_used_seconds + $2,
                   revision = revision + 1, updated_at = $3
               WHERE id = $4 AND revision = $5 AND active_evaluation_id = $6"#,
        )
        .bind(i64::try_from(tokens_used)?)
        .bind(i64::try_from(time_used_seconds)?)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(current.revision)?)
        .bind(evaluation_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ObjectiveMutation::Updated(
                self.get_objective(id)
                    .await?
                    .ok_or("Objective Evaluation 结束后无法读取")?,
            ));
        }
        Ok(match self.get_objective(id).await? {
            Some(current) => ObjectiveMutation::Conflict { current },
            None => ObjectiveMutation::NotFound,
        })
    }
}

#[async_trait::async_trait]
impl SessionProjectionStore for PostgresStore {
    async fn query_session_projections(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
    ) -> Result<Vec<Event>, StoreError> {
        let mut builder = QueryBuilder::<Postgres>::new(
            r#"SELECT projection.event_sequence AS sequence, e.id, e.timestamp,
                      e.actor, e.type, e.topic, e.payload
               FROM session_projections projection
               JOIN events e ON e.id = projection.event_id
               WHERE projection.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(" AND (");
        if include_context_wide {
            builder.push("projection.session_id IS NULL");
            if !session_ids.is_empty() {
                builder.push(" OR ");
            }
        }
        if !session_ids.is_empty() {
            builder.push("projection.session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in session_ids {
                separated.push_bind(session_id);
            }
            builder.push(")");
        } else if !include_context_wide {
            builder.push("FALSE");
        }
        builder.push(") ORDER BY projection.event_sequence ASC");
        builder
            .build()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| {
                let payload = row.get::<JsonValue, _>("payload");
                Ok(Event {
                    id: row.get("id"),
                    sequence: u64::try_from(row.get::<i64, _>("sequence")).ok(),
                    timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: serde_json::from_value(payload)?,
                })
            })
            .collect()
    }

    async fn read_context_encoding_state_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
        known_context_state_revision: Option<u64>,
    ) -> Result<ContextEncodingStateSnapshot, StoreError> {
        let known_context_state_revision = known_context_state_revision
            .map(i64::try_from)
            .transpose()?;
        let mut builder = QueryBuilder::<Postgres>::new(
            r#"SELECT snapshot.row_kind, snapshot.event_sequence,
                      snapshot.event_id, snapshot.event_timestamp,
                      snapshot.event_actor, snapshot.event_type,
                      snapshot.event_topic, snapshot.event_payload,
                      snapshot.mind_context_id, snapshot.mind_revision,
                      snapshot.mind_state_json, snapshot.mind_state_hash,
                      snapshot.mind_head_event_id, snapshot.mind_updated_at,
                      snapshot.event_visibility_snapshot
               FROM ("#,
        );
        #[cfg(feature = "context-db")]
        let use_context_db = self.context_db.is_some();
        #[cfg(not(feature = "context-db"))]
        let use_context_db = false;
        if use_context_db {
            builder.push(
                r#"SELECT 0 AS sort_key, 'mind'::TEXT AS row_kind,
                        NULL::BIGINT AS event_sequence,
                        NULL::TEXT AS event_id, NULL::TEXT AS event_timestamp,
                        NULL::TEXT AS event_actor, NULL::TEXT AS event_type,
                        NULL::TEXT AS event_topic, NULL::JSONB AS event_payload,
                        context_db.context_id AS mind_context_id,
                        runtime_head.revision AS mind_revision,
                        CASE WHEN runtime_head.revision = "#,
            );
            builder.push_bind(known_context_state_revision);
            builder.push(
                r#" THEN NULL::JSONB ELSE jsonb_build_object(
                          'context_id', context_db.context_id,
                          'revision', context_db.revision,
                          'root_node_id', context_db.root_node_id,
                          'root_hash', context_db.root_hash,
                          'nodes', COALESCE(
                            (SELECT jsonb_agg(
                               jsonb_build_object(
                                 'node_id', node.node_id,
                                 'parent_id', node.parent_id,
                                 'order_key', node.order_key,
                                 'owner_domain', node.owner_domain,
                                 'node_revision', node.node_revision,
                                 'body_sexpr', node.body_sexpr,
                                 'content_hash', node.content_hash,
                                 'subtree_hash', node.subtree_hash
                               ) ORDER BY node.parent_id, node.order_key, node.node_id
                             )
                             FROM experimental_contextdb_nodes node
                             WHERE node.context_id = context_db.context_id),
                            '[]'::jsonb
                          )
                        ) END AS mind_state_json,
                        runtime_head.state_hash AS mind_state_hash,
                        runtime_head.head_event_id AS mind_head_event_id,
                        runtime_head.updated_at AS mind_updated_at,
                        NULL::TEXT AS event_visibility_snapshot
                 FROM experimental_contextdb_contexts context_db
                 JOIN experimental_contextdb_runtime_heads runtime_head
                   ON runtime_head.context_id = context_db.context_id
                 WHERE context_db.context_id = "#,
            );
            builder.push_bind(context_id);
            builder.push(" AND context_db.schema_version = 1");
        } else {
            builder.push(
                r#"SELECT 0 AS sort_key, 'mind'::TEXT AS row_kind,
                        NULL::BIGINT AS event_sequence,
                        NULL::TEXT AS event_id, NULL::TEXT AS event_timestamp,
                        NULL::TEXT AS event_actor, NULL::TEXT AS event_type,
                        NULL::TEXT AS event_topic, NULL::JSONB AS event_payload,
                        projection.context_id AS mind_context_id,
                        projection.revision AS mind_revision,
                        CASE WHEN projection.revision = "#,
            );
            builder.push_bind(known_context_state_revision);
            builder.push(
                r#" THEN NULL::JSONB ELSE projection.state_json END AS mind_state_json,
                        projection.state_hash AS mind_state_hash,
                        head.head_event_id AS mind_head_event_id,
                        projection.updated_at AS mind_updated_at,
                        NULL::TEXT AS event_visibility_snapshot
                 FROM mind_projections projection
                 JOIN context_heads head ON head.context_id = projection.context_id
                 WHERE projection.context_id = "#,
            );
            builder.push_bind(context_id);
            builder.push(
                r#" AND projection.revision = head.revision
                   AND projection.state_hash = head.projection_hash"#,
            );
        }
        builder.push(
            r#"
                 UNION ALL
                 SELECT 1 AS sort_key, 'event'::TEXT AS row_kind,
                        e.sequence AS event_sequence, e.id AS event_id,
                        e.timestamp AS event_timestamp, e.actor AS event_actor,
                        e.type AS event_type, e.topic AS event_topic,
                        e.payload AS event_payload,
                        NULL::TEXT AS mind_context_id,
                        NULL::BIGINT AS mind_revision,
                        NULL::JSONB AS mind_state_json,
                        NULL::TEXT AS mind_state_hash,
                        NULL::TEXT AS mind_head_event_id,
                        NULL::TEXT AS mind_updated_at,
                        NULL::TEXT AS event_visibility_snapshot
               FROM session_projections projection
               JOIN events e ON e.id = projection.event_id
               WHERE projection.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(" AND (");
        if include_context_wide {
            builder.push("projection.session_id IS NULL");
            if !session_ids.is_empty() {
                builder.push(" OR ");
            }
        }
        if !session_ids.is_empty() {
            builder.push("projection.session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in session_ids {
                separated.push_bind(session_id);
            }
            builder.push(")");
        } else if !include_context_wide {
            builder.push("FALSE");
        }
        builder.push(
            r#")
                 UNION ALL
                 SELECT 2 AS sort_key, 'frontier'::TEXT AS row_kind,
                        COALESCE(MAX(e.sequence), 0)::BIGINT AS event_sequence,
                        NULL::TEXT AS event_id, NULL::TEXT AS event_timestamp,
                        NULL::TEXT AS event_actor, NULL::TEXT AS event_type,
                        NULL::TEXT AS event_topic, NULL::JSONB AS event_payload,
                        NULL::TEXT AS mind_context_id,
                        NULL::BIGINT AS mind_revision,
                        NULL::JSONB AS mind_state_json,
                        NULL::TEXT AS mind_state_hash,
                        NULL::TEXT AS mind_head_event_id,
                        NULL::TEXT AS mind_updated_at,
                        pg_current_snapshot()::TEXT AS event_visibility_snapshot
                 FROM events e WHERE e.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(") snapshot ORDER BY snapshot.sort_key, snapshot.event_sequence ASC");
        let rows = builder.build().fetch_all(&self.pool).await?;
        let mut context_state_head = None;
        let mut context_state = None;
        let mut events = Vec::with_capacity(rows.len().saturating_sub(2));
        let mut event_sequence_upper_bound = 0;
        let mut event_visibility_snapshot = None;
        for row in rows {
            match row.get::<String, _>("row_kind").as_str() {
                "mind" => {
                    let context_id = row
                        .get::<Option<String>, _>("mind_context_id")
                        .ok_or("Mind Projection snapshot 缺少 context_id")?;
                    let revision = u64::try_from(
                        row.get::<Option<i64>, _>("mind_revision")
                            .ok_or("Mind Projection snapshot 缺少 revision")?,
                    )?;
                    let updated_at = parse_time(
                        &row.get::<Option<String>, _>("mind_updated_at")
                            .ok_or("Mind Projection snapshot 缺少 updated_at")?,
                    )?;
                    let state_hash = row
                        .get::<Option<String>, _>("mind_state_hash")
                        .ok_or("Context state snapshot 缺少 state_hash")?;
                    let head_event_id: Option<String> = row.get("mind_head_event_id");
                    context_state_head = Some(ContextStateHead {
                        context_id: context_id.clone(),
                        revision,
                        state_hash: state_hash.clone(),
                        head_event_id: head_event_id.clone(),
                        updated_at,
                    });
                    #[cfg(feature = "context-db")]
                    if let Some(context_db) = &self.context_db {
                        if let Some(value) = row.get::<Option<JsonValue>, _>("mind_state_json") {
                            context_state =
                                context_db.decode_context_state_snapshot_value(value)?;
                        }
                        continue;
                    }
                    if let Some(state) = row.get::<Option<JsonValue>, _>("mind_state_json") {
                        context_state = Some(ContextStateRecord {
                            context_id,
                            revision,
                            state: serde_json::from_value(state)?,
                            state_hash,
                            head_event_id,
                            updated_at,
                        });
                    }
                }
                "event" => events.push(Event {
                    id: row
                        .get::<Option<String>, _>("event_id")
                        .ok_or("Context Encoding snapshot Event 缺少 id")?,
                    sequence: Some(u64::try_from(
                        row.get::<Option<i64>, _>("event_sequence")
                            .ok_or("Context Encoding snapshot Event 缺少 sequence")?,
                    )?),
                    timestamp: parse_time(
                        &row.get::<Option<String>, _>("event_timestamp")
                            .ok_or("Context Encoding snapshot Event 缺少 timestamp")?,
                    )?,
                    actor: row
                        .get::<Option<String>, _>("event_actor")
                        .ok_or("Context Encoding snapshot Event 缺少 actor")?,
                    event_type: row
                        .get::<Option<String>, _>("event_type")
                        .ok_or("Context Encoding snapshot Event 缺少 type")?,
                    topic: row
                        .get::<Option<String>, _>("event_topic")
                        .ok_or("Context Encoding snapshot Event 缺少 topic")?,
                    payload: serde_json::from_value(
                        row.get::<Option<JsonValue>, _>("event_payload")
                            .ok_or("Context Encoding snapshot Event 缺少 payload")?,
                    )?,
                }),
                "frontier" => {
                    event_sequence_upper_bound = u64::try_from(
                        row.get::<Option<i64>, _>("event_sequence")
                            .ok_or("Context Encoding snapshot 缺少 Event frontier")?,
                    )?;
                    event_visibility_snapshot = row.get("event_visibility_snapshot");
                }
                other => {
                    return Err(format!("未知 Context Encoding snapshot row kind '{other}'").into())
                }
            }
        }
        Ok(ContextEncodingStateSnapshot {
            context_state_head,
            context_state,
            events,
            event_sequence_upper_bound,
            event_visibility_snapshot,
        })
    }
}

#[async_trait::async_trait]
impl TimerStore for PostgresStore {
    async fn upsert_runtime_timer(
        &self,
        timer: NewRuntimeTimer,
    ) -> Result<RuntimeTimerRecord, StoreError> {
        if timer.id.trim().is_empty() || timer.owner_id.trim().is_empty() {
            return Err("Runtime Timer id/owner_id 不能为空".into());
        }
        let now = now_text();
        sqlx::query(
            r#"INSERT INTO runtime_timers
               (id, generation, kind, owner_id, due_at, status, payload_json,
                created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $7)
               ON CONFLICT(id) DO UPDATE SET
                 generation = EXCLUDED.generation,
                 kind = EXCLUDED.kind,
                 owner_id = EXCLUDED.owner_id,
                 due_at = EXCLUDED.due_at,
                 status = 'pending',
                 payload_json = EXCLUDED.payload_json,
                 claimed_by = NULL,
                 claim_expires_at = NULL,
                 last_error = NULL,
                 updated_at = EXCLUDED.updated_at,
                 fired_at = NULL
               WHERE EXCLUDED.generation > runtime_timers.generation
                  OR (EXCLUDED.generation = runtime_timers.generation
                      AND runtime_timers.status = 'cancelled')"#,
        )
        .bind(&timer.id)
        .bind(i64::try_from(timer.generation)?)
        .bind(timer.kind.as_str())
        .bind(&timer.owner_id)
        .bind(
            timer
                .due_at
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .bind(&timer.payload)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        self.get_runtime_timer(&timer.id)
            .await?
            .ok_or_else(|| format!("Runtime Timer '{}' upsert 后不存在", timer.id).into())
    }

    async fn get_runtime_timer(&self, id: &str) -> Result<Option<RuntimeTimerRecord>, StoreError> {
        sqlx::query("SELECT * FROM runtime_timers WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(timer_from_row)
            .transpose()
    }

    async fn list_runtime_timers(
        &self,
        status: Option<RuntimeTimerStatus>,
    ) -> Result<Vec<RuntimeTimerRecord>, StoreError> {
        let rows = if let Some(status) = status {
            sqlx::query("SELECT * FROM runtime_timers WHERE status = $1 ORDER BY due_at, id")
                .bind(status.as_str())
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query("SELECT * FROM runtime_timers ORDER BY due_at, id")
                .fetch_all(&self.pool)
                .await?
        };
        rows.iter().map(timer_from_row).collect()
    }

    async fn next_runtime_timer_due_at(&self) -> Result<Option<DateTime<Utc>>, StoreError> {
        let due_at = sqlx::query_scalar::<_, Option<String>>(
            r#"SELECT MIN(CASE WHEN status = 'pending' THEN due_at ELSE claim_expires_at END)
               FROM runtime_timers
               WHERE status = 'pending'
                  OR (status = 'claimed' AND claim_expires_at IS NOT NULL)"#,
        )
        .fetch_one(&self.pool)
        .await?;
        due_at.as_deref().map(parse_time).transpose()
    }

    async fn claim_due_runtime_timers(
        &self,
        now: DateTime<Utc>,
        claim_token: &str,
        claim_expires_at: DateTime<Utc>,
        limit: usize,
    ) -> Result<Vec<RuntimeTimerRecord>, StoreError> {
        if claim_token.trim().is_empty() {
            return Err("Runtime Timer claim token 不能为空".into());
        }
        if limit == 0 {
            return Ok(Vec::new());
        }
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let expires = claim_expires_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // SKIP LOCKED is the cross-worker ownership boundary. Competing
        // workers never wait behind or double-claim the same timer row.
        let rows = sqlx::query(
            r#"WITH due AS (
                 SELECT id FROM runtime_timers
                 WHERE (status = 'pending' AND due_at <= $1)
                    OR (status = 'claimed' AND claim_expires_at <= $1)
                 ORDER BY CASE WHEN status = 'pending' THEN due_at ELSE claim_expires_at END, id
                 FOR UPDATE SKIP LOCKED
                 LIMIT $2
               )
               UPDATE runtime_timers timer
               SET status = 'claimed', claimed_by = $3,
                   claim_expires_at = $4, updated_at = $1
               FROM due
               WHERE timer.id = due.id
               RETURNING timer.*"#,
        )
        .bind(&now)
        .bind(i64::try_from(limit)?)
        .bind(claim_token)
        .bind(&expires)
        .fetch_all(&self.pool)
        .await?;
        let mut records = rows
            .iter()
            .map(timer_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        records.sort_by(|left, right| {
            left.due_at
                .cmp(&right.due_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records)
    }

    async fn complete_runtime_timer(
        &self,
        id: &str,
        generation: u64,
        claim_token: &str,
    ) -> Result<bool, StoreError> {
        let now = now_text();
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'fired', claimed_by = NULL, claim_expires_at = NULL,
                   last_error = NULL, updated_at = $1, fired_at = $1
               WHERE id = $2 AND generation = $3
                 AND status = 'claimed' AND claimed_by = $4"#,
        )
        .bind(&now)
        .bind(id)
        .bind(i64::try_from(generation)?)
        .bind(claim_token)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    async fn retry_runtime_timer(
        &self,
        id: &str,
        generation: u64,
        claim_token: &str,
        due_at: DateTime<Utc>,
        error: Option<&str>,
    ) -> Result<bool, StoreError> {
        let error = error.map(|value| value.chars().take(10_000).collect::<String>());
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'pending', due_at = $1, claimed_by = NULL,
                   claim_expires_at = NULL, last_error = $2, updated_at = $3
               WHERE id = $4 AND generation = $5
                 AND status = 'claimed' AND claimed_by = $6"#,
        )
        .bind(due_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(error)
        .bind(now_text())
        .bind(id)
        .bind(i64::try_from(generation)?)
        .bind(claim_token)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    async fn cancel_runtime_timer(&self, id: &str) -> Result<bool, StoreError> {
        let result = sqlx::query(
            r#"UPDATE runtime_timers
               SET status = 'cancelled', claimed_by = NULL,
                   claim_expires_at = NULL, updated_at = $1
               WHERE id = $2 AND status = 'pending'"#,
        )
        .bind(now_text())
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}

#[async_trait::async_trait]
impl ContextStore for PostgresStore {
    async fn get_context_state(
        &self,
        context_id: &str,
    ) -> Result<Option<ContextStateRecord>, StoreError> {
        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            return Ok(context_db.load_context_state(context_id).await?);
        }
        let Some(projection) = get_projection_consistent(&self.pool, context_id).await? else {
            return Ok(None);
        };
        Ok(Some(ContextStateRecord {
            context_id: projection.context_id,
            revision: projection.revision,
            state: serde_json::from_value(projection.state)?,
            state_hash: projection.state_hash,
            head_event_id: projection.head_event_id,
            updated_at: projection.updated_at,
        }))
    }

    async fn list_context_state_summaries(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<ContextStateSummary>, StoreError> {
        if context_ids.is_empty() {
            return Ok(Vec::new());
        }
        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            let mut transaction = self.pool.begin().await?;
            let heads = context_db
                .load_projection_heads_in_transaction(&mut transaction, context_ids)
                .await?;
            transaction.commit().await?;
            return Ok(heads
                .into_iter()
                .map(|head| ContextStateSummary {
                    context_id: head.context_id,
                    revision: head.revision,
                    updated_at: head.updated_at,
                })
                .collect());
        }
        let rows = sqlx::query(
            r#"SELECT p.context_id, p.revision, p.updated_at
               FROM mind_projections p
               JOIN context_heads h ON h.context_id = p.context_id
                 AND h.revision = p.revision
                 AND h.projection_hash = p.state_hash
               WHERE p.context_id = ANY($1)
               ORDER BY p.updated_at DESC, p.context_id"#,
        )
        .bind(context_ids)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                Ok(ContextStateSummary {
                    context_id: row.get("context_id"),
                    revision: u64::try_from(row.get::<i64, _>("revision"))?,
                    updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
                })
            })
            .collect()
    }

    async fn get_latest_context_snapshot(
        &self,
        context_id: &str,
    ) -> Result<Option<MindSnapshotRecord>, StoreError> {
        let row = sqlx::query(
            r#"SELECT id, context_id, revision, state_json, state_hash,
                      head_event_id, created_at
               FROM mind_snapshots WHERE context_id = $1
               ORDER BY revision DESC LIMIT 1"#,
        )
        .bind(context_id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| {
            Ok(MindSnapshotRecord {
                id: row.get("id"),
                context_id: row.get("context_id"),
                revision: u64::try_from(row.get::<i64, _>("revision"))
                    .map_err(|_| "Context Snapshot revision 不能为负数")?,
                state: row.get("state_json"),
                state_hash: row.get("state_hash"),
                head_event_id: row.get("head_event_id"),
                created_at: parse_time(&row.get::<String, _>("created_at"))?,
            })
        })
        .transpose()
    }

    async fn initialize_context_state(
        &self,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateRecord, StoreError> {
        self.initialize_context_state_impl(
            context_id,
            state,
            commitment,
            head_event_id,
            recall_documents,
        )
        .await
    }

    async fn commit_context_mutation_transaction(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: &crate::context_store::ContextMutationPlan,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, StoreError> {
        self.commit_context_mutation_transaction_impl(
            event,
            attention_updates,
            session_projection,
            mutation_plan,
            next_state,
            next_commitment,
            recall_documents,
        )
        .await
    }

    async fn commit_context_seed_transaction(
        &self,
        event: &Event,
        target_context_id: &str,
        source_context_id: &str,
        source_version: u64,
        source_state_hash: &str,
        projection_kind: &str,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, StoreError> {
        self.commit_context_seed_transaction_impl(
            event,
            target_context_id,
            source_context_id,
            source_version,
            source_state_hash,
            projection_kind,
            next_state,
            next_commitment,
            recall_documents,
        )
        .await
    }
}

#[async_trait::async_trait]
impl MindProjectionStore for PostgresStore {
    async fn get_mind_projection(
        &self,
        context_id: &str,
    ) -> Result<Option<MindProjectionRecord>, StoreError> {
        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            return Ok(context_db.load_projection(context_id).await?);
        }
        get_projection_consistent(&self.pool, context_id).await
    }

    async fn list_mind_projection_heads(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<MindProjectionHead>, StoreError> {
        Ok(
            ContextStore::list_context_state_summaries(self, context_ids)
                .await?
                .into_iter()
                .map(|summary| MindProjectionHead {
                    context_id: summary.context_id,
                    revision: summary.revision,
                    updated_at: summary.updated_at,
                })
                .collect(),
        )
    }

    async fn get_latest_mind_snapshot(
        &self,
        context_id: &str,
    ) -> Result<Option<MindSnapshotRecord>, StoreError> {
        ContextStore::get_latest_context_snapshot(self, context_id).await
    }

    async fn initialize_mind_projection(
        &self,
        projection: NewMindProjection,
    ) -> Result<MindProjectionRecord, StoreError> {
        self.initialize_mind_projection_impl(projection).await
    }

    async fn commit_mind_projection_transaction(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: Option<&crate::context_store::ContextMutationPlan>,
        expected_revision: u64,
        next_projection: NewMindProjection,
    ) -> Result<MindProjectionCommit, StoreError> {
        self.commit_mind_projection_transaction_impl(
            event,
            attention_updates,
            session_projection,
            mutation_plan,
            expected_revision,
            next_projection,
        )
        .await
    }
}

impl PostgresStore {
    async fn initialize_context_state_impl(
        &self,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateRecord, StoreError> {
        if commitment.revision() != state.version
            || commitment.state_hash() != crate::context_store::context_state_hash(state)?
        {
            return Err("Context initialization commitment differs from its typed state".into());
        }
        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            let now = now_text();
            let now_instant = parse_time(&now)?;
            let mut tx = self.pool.begin().await?;
            let context = sqlx::query("SELECT id FROM cognitive_contexts WHERE id = $1 FOR UPDATE")
                .bind(context_id)
                .fetch_optional(&mut *tx)
                .await?;
            if context.is_none() {
                return Err(format!("Context '{context_id}' 不存在").into());
            }
            let already_initialized = context_db
                .load_context_state_in_transaction(&mut tx, context_id)
                .await?
                .is_some();
            let installed = context_db
                .install_context_state_in_transaction(
                    &mut tx,
                    context_id,
                    state,
                    commitment,
                    head_event_id,
                    now_instant,
                )
                .await?;
            if !already_initialized {
                for document in recall_documents {
                    enqueue_recall_document_in_tx(&mut tx, document).await?;
                }
            }
            tx.commit().await?;
            return Ok(installed);
        }
        let installed = self
            .initialize_mind_projection(NewMindProjection {
                context_id: context_id.to_string(),
                revision: state.version,
                state: serde_json::to_value(state)?,
                state_hash: commitment.state_hash().to_string(),
                head_event_id: head_event_id.map(str::to_string),
                recall_documents: recall_documents.to_vec(),
            })
            .await?;
        Ok(ContextStateRecord {
            context_id: installed.context_id,
            revision: installed.revision,
            state: serde_json::from_value(installed.state)?,
            state_hash: installed.state_hash,
            head_event_id: installed.head_event_id,
            updated_at: installed.updated_at,
        })
    }
}

impl PostgresStore {
    async fn initialize_mind_projection_impl(
        &self,
        projection: NewMindProjection,
    ) -> Result<MindProjectionRecord, StoreError> {
        let revision = i64::try_from(projection.revision)?;
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        let context = sqlx::query("SELECT id FROM cognitive_contexts WHERE id = $1 FOR UPDATE")
            .bind(&projection.context_id)
            .fetch_optional(&mut *tx)
            .await?;
        if context.is_none() {
            return Err(format!("Context '{}' 不存在", projection.context_id).into());
        }
        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            let already_initialized = context_db
                .load_projection_in_transaction(&mut tx, &projection.context_id)
                .await?
                .is_some();
            let installed = context_db
                .install_projection_in_transaction(&mut tx, &projection, parse_time(&now)?)
                .await?;
            if !already_initialized {
                for document in &projection.recall_documents {
                    enqueue_recall_document_in_tx(&mut tx, document).await?;
                }
            }
            tx.commit().await?;
            return Ok(installed);
        }
        let counts = sqlx::query(
            r#"SELECT (SELECT COUNT(*) FROM context_heads WHERE context_id = $1) AS heads,
                      (SELECT COUNT(*) FROM mind_projections WHERE context_id = $1) AS projections"#,
        )
        .bind(&projection.context_id)
        .fetch_one(&mut *tx)
        .await?;
        let heads = counts.get::<i64, _>("heads");
        let projections = counts.get::<i64, _>("projections");
        if heads != projections {
            return Err(format!(
                "Context '{}' 的 Mind Projection 仅存在部分记录，拒绝自动修补",
                projection.context_id
            )
            .into());
        }
        if heads == 0 {
            sqlx::query(
                r#"INSERT INTO context_heads
                   (context_id, revision, projection_hash, head_event_id, updated_at)
                   VALUES ($1, $2, $3, $4, $5)"#,
            )
            .bind(&projection.context_id)
            .bind(revision)
            .bind(&projection.state_hash)
            .bind(&projection.head_event_id)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                r#"INSERT INTO mind_projections
                   (context_id, revision, state_json, state_hash, updated_at)
                   VALUES ($1, $2, $3, $4, $5)"#,
            )
            .bind(&projection.context_id)
            .bind(revision)
            .bind(&projection.state)
            .bind(&projection.state_hash)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            for document in &projection.recall_documents {
                enqueue_recall_document_in_tx(&mut tx, document).await?;
            }
        }
        let installed = get_projection(&mut *tx, &projection.context_id)
            .await?
            .ok_or("安装后的 PostgreSQL Mind Projection 不完整")?;
        tx.commit().await?;
        Ok(installed)
    }
}

impl PostgresStore {
    // Mirrors the ContextStore transactional contract one-for-one so no
    // mutation, session projection, or Recall input can be dropped in an
    // adapter-specific wrapper.
    #[allow(clippy::too_many_arguments)]
    async fn commit_context_mutation_transaction_impl(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: &crate::context_store::ContextMutationPlan,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, StoreError> {
        mutation_plan
            .validate_shape()
            .map_err(|error| -> StoreError { error.into() })?;
        if mutation_plan.next_revision != mutation_plan.expected_revision.saturating_add(1)
            || next_state.version != mutation_plan.next_revision
            || event.payload.get("context_id").and_then(JsonValue::as_str)
                != Some(mutation_plan.context_id.as_str())
        {
            return Err("native Context Mutation revision or Event route differs".into());
        }

        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            let now = now_text();
            let now_instant = parse_time(&now)?;
            let mut tx = self.pool.begin().await?;
            let committed_head = match context_db
                .apply_mutation_plan_in_transaction(
                    &mut tx,
                    mutation_plan,
                    next_state,
                    next_commitment,
                    &event.id,
                    now_instant,
                )
                .await
            {
                Ok(head) => head,
                Err(crate::context_db::ContextDbError::Conflict { actual, .. }) => {
                    tx.rollback().await?;
                    return Ok(ContextStateCommit::Conflict {
                        current_revision: Some(actual),
                    });
                }
                Err(error) => return Err(error.into()),
            };
            for update in attention_updates {
                let changed = sqlx::query(
                    r#"UPDATE sessions SET attention_state = $1,
                              attention_revision = attention_revision + 1,
                              attention_reason = $2, attention_changed_at = $3,
                              attention_event_id = $4, updated_at = $3
                       WHERE id = $5 AND context_id = $6 AND attention_revision = $7"#,
                )
                .bind(update.state.as_str())
                .bind(&update.reason)
                .bind(
                    update
                        .changed_at
                        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
                )
                .bind(&update.event_id)
                .bind(&update.session_id)
                .bind(&update.context_id)
                .bind(i64::try_from(update.expected_revision)?)
                .execute(&mut *tx)
                .await?;
                if changed.rows_affected() != 1 {
                    return Err(format!(
                        "Session '{}' attention revision 冲突或 Context 不匹配",
                        update.session_id
                    )
                    .into());
                }
            }
            append_event_in_tx(&mut tx, event).await?;
            mutate_session_projection_in_tx(&mut tx, &mutation_plan.context_id, session_projection)
                .await?;
            for document in recall_documents {
                enqueue_recall_document_in_tx(&mut tx, document).await?;
            }
            if requires_snapshot(event, mutation_plan.next_revision) {
                let snapshot = NewMindProjection {
                    context_id: mutation_plan.context_id.clone(),
                    revision: mutation_plan.next_revision,
                    state: serde_json::to_value(next_state)?,
                    state_hash: mutation_plan.next_state_hash.clone(),
                    head_event_id: Some(event.id.clone()),
                    recall_documents: Vec::new(),
                };
                insert_snapshot_in_tx(&mut tx, &snapshot, &event.id, &now).await?;
            }
            tx.commit().await?;
            return Ok(ContextStateCommit::Committed {
                head: committed_head,
            });
        }

        if next_commitment.revision() != next_state.version
            || next_commitment.state_hash() != mutation_plan.next_state_hash
        {
            return Err(
                "legacy fallback state differs from its native Context Mutation fence".into(),
            );
        }
        let committed = self
            .commit_mind_projection_transaction(
                event,
                attention_updates,
                session_projection,
                Some(mutation_plan),
                mutation_plan.expected_revision,
                NewMindProjection {
                    context_id: mutation_plan.context_id.clone(),
                    revision: mutation_plan.next_revision,
                    state: serde_json::to_value(next_state)?,
                    state_hash: mutation_plan.next_state_hash.clone(),
                    head_event_id: Some(event.id.clone()),
                    recall_documents: recall_documents.to_vec(),
                },
            )
            .await?;
        Ok(match committed {
            MindProjectionCommit::Committed { projection } => ContextStateCommit::Committed {
                head: crate::context_store::ContextStateHead {
                    context_id: projection.context_id,
                    revision: projection.revision,
                    state_hash: projection.state_hash,
                    head_event_id: projection.head_event_id,
                    updated_at: projection.updated_at,
                },
            },
            MindProjectionCommit::Conflict { current_revision } => {
                ContextStateCommit::Conflict { current_revision }
            }
        })
    }
}

impl PostgresStore {
    async fn commit_mind_projection_transaction_impl(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: Option<&crate::context_store::ContextMutationPlan>,
        expected_revision: u64,
        next_projection: NewMindProjection,
    ) -> Result<MindProjectionCommit, StoreError> {
        if let Some(plan) = mutation_plan {
            plan.validate_shape()
                .map_err(|error| -> StoreError { error.into() })?;
            if plan.context_id != next_projection.context_id
                || plan.expected_revision != expected_revision
                || plan.next_revision != next_projection.revision
                || plan.next_state_hash != next_projection.state_hash
            {
                return Err("Context Mutation plan and PostgreSQL projection fence differ".into());
            }
        }
        if next_projection.head_event_id.as_deref() != Some(event.id.as_str()) {
            return Err(
                "Mind Projection head_event_id 必须指向本次 Context transaction Event".into(),
            );
        }
        if next_projection.revision != expected_revision.saturating_add(1) {
            return Err("Mind Projection 下一 revision 必须等于 expected_revision + 1".into());
        }
        if event.payload.get("context_id").and_then(JsonValue::as_str)
            != Some(next_projection.context_id.as_str())
        {
            return Err("Context transaction Event 与 Mind Projection 的 context_id 不一致".into());
        }
        let expected = i64::try_from(expected_revision)?;
        let next = i64::try_from(next_projection.revision)?;
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            let plan = mutation_plan.ok_or(
                "authoritative PostgreSQL ContextDB commits require a domain-emitted Context Mutation plan",
            )?;
            let next_state = serde_json::from_value::<crate::context_state::MindState>(
                next_projection.state.clone(),
            )?;
            let next_commitment = crate::context_store::context_state_commitment(&next_state)?;
            let committed_head = match context_db
                .apply_mutation_plan_in_transaction(
                    &mut tx,
                    plan,
                    &next_state,
                    &next_commitment,
                    &event.id,
                    parse_time(&now)?,
                )
                .await
            {
                Ok(head) => head,
                Err(crate::context_db::ContextDbError::Conflict { actual, .. }) => {
                    tx.rollback().await?;
                    return Ok(MindProjectionCommit::Conflict {
                        current_revision: Some(actual),
                    });
                }
                Err(error) => return Err(error.into()),
            };
            for update in attention_updates {
                let changed = sqlx::query(
                    r#"UPDATE sessions SET attention_state = $1,
                              attention_revision = attention_revision + 1,
                              attention_reason = $2, attention_changed_at = $3,
                              attention_event_id = $4, updated_at = $3
                       WHERE id = $5 AND context_id = $6 AND attention_revision = $7"#,
                )
                .bind(update.state.as_str())
                .bind(&update.reason)
                .bind(
                    update
                        .changed_at
                        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
                )
                .bind(&update.event_id)
                .bind(&update.session_id)
                .bind(&update.context_id)
                .bind(i64::try_from(update.expected_revision)?)
                .execute(&mut *tx)
                .await?;
                if changed.rows_affected() != 1 {
                    return Err(format!(
                        "Session '{}' attention revision 冲突或 Context 不匹配",
                        update.session_id
                    )
                    .into());
                }
            }
            append_event_in_tx(&mut tx, event).await?;
            mutate_session_projection_in_tx(
                &mut tx,
                &next_projection.context_id,
                session_projection,
            )
            .await?;
            for document in &next_projection.recall_documents {
                enqueue_recall_document_in_tx(&mut tx, document).await?;
            }
            if requires_snapshot(event, next_projection.revision) {
                insert_snapshot_in_tx(&mut tx, &next_projection, &event.id, &now).await?;
            }
            tx.commit().await?;
            return Ok(MindProjectionCommit::Committed {
                projection: MindProjectionRecord {
                    context_id: committed_head.context_id,
                    revision: committed_head.revision,
                    state: next_projection.state,
                    state_hash: committed_head.state_hash,
                    head_event_id: committed_head.head_event_id,
                    updated_at: committed_head.updated_at,
                },
            });
        }
        let head = sqlx::query(
            r#"UPDATE context_heads SET revision = $1, projection_hash = $2,
                      head_event_id = $3, updated_at = $4
               WHERE context_id = $5 AND revision = $6"#,
        )
        .bind(next)
        .bind(&next_projection.state_hash)
        .bind(&event.id)
        .bind(&now)
        .bind(&next_projection.context_id)
        .bind(expected)
        .execute(&mut *tx)
        .await?;
        if head.rows_affected() != 1 {
            tx.rollback().await?;
            let current = sqlx::query_scalar::<_, i64>(
                "SELECT revision FROM context_heads WHERE context_id = $1",
            )
            .bind(&next_projection.context_id)
            .fetch_optional(&self.pool)
            .await?
            .map(u64::try_from)
            .transpose()?;
            return Ok(MindProjectionCommit::Conflict {
                current_revision: current,
            });
        }
        let materialized = sqlx::query(
            r#"UPDATE mind_projections SET revision = $1, state_json = $2,
                      state_hash = $3, updated_at = $4
               WHERE context_id = $5 AND revision = $6"#,
        )
        .bind(next)
        .bind(&next_projection.state)
        .bind(&next_projection.state_hash)
        .bind(&now)
        .bind(&next_projection.context_id)
        .bind(expected)
        .execute(&mut *tx)
        .await?;
        if materialized.rows_affected() != 1 {
            return Err(format!(
                "Context '{}' 的 Mind Projection revision 与 head 不一致",
                next_projection.context_id
            )
            .into());
        }
        for update in attention_updates {
            let changed = sqlx::query(
                r#"UPDATE sessions SET attention_state = $1, attention_revision = attention_revision + 1,
                          attention_reason = $2, attention_changed_at = $3, attention_event_id = $4,
                          updated_at = $3
                   WHERE id = $5 AND context_id = $6 AND attention_revision = $7"#,
            )
            .bind(update.state.as_str())
            .bind(&update.reason)
            .bind(update.changed_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .bind(&update.event_id)
            .bind(&update.session_id)
            .bind(&update.context_id)
            .bind(i64::try_from(update.expected_revision)?)
            .execute(&mut *tx)
            .await?;
            if changed.rows_affected() != 1 {
                return Err(format!(
                    "Session '{}' attention revision 冲突或 Context 不匹配",
                    update.session_id
                )
                .into());
            }
        }
        append_event_in_tx(&mut tx, event).await?;
        mutate_session_projection_in_tx(&mut tx, &next_projection.context_id, session_projection)
            .await?;
        for document in &next_projection.recall_documents {
            enqueue_recall_document_in_tx(&mut tx, document).await?;
        }
        if requires_snapshot(event, next_projection.revision) {
            insert_snapshot_in_tx(&mut tx, &next_projection, &event.id, &now).await?;
        }
        let committed = get_projection(&mut *tx, &next_projection.context_id)
            .await?
            .ok_or("提交后 PostgreSQL Mind Projection 不完整")?;
        tx.commit().await?;
        Ok(MindProjectionCommit::Committed {
            projection: committed,
        })
    }
}

impl PostgresStore {
    // Mirrors the ContextStore seed contract one-for-one at the SQL boundary.
    #[allow(clippy::too_many_arguments)]
    async fn commit_context_seed_transaction_impl(
        &self,
        event: &Event,
        target_context_id: &str,
        source_context_id: &str,
        source_version: u64,
        source_state_hash: &str,
        projection_kind: &str,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<ContextStateCommit, StoreError> {
        if next_state.version != 0 || next_commitment.revision() != 0 {
            return Err("Seed Context revision 必须为 0".into());
        }
        if next_commitment.state_hash() != crate::context_store::context_state_hash(next_state)? {
            return Err("Seed Context commitment 与原生状态不一致".into());
        }
        if event.payload.get("context_id").and_then(JsonValue::as_str) != Some(target_context_id) {
            return Err("Seed Event 与目标 Context 的 context_id 不一致".into());
        }
        let state_value = serde_json::to_value(next_state)?;
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        #[cfg(feature = "context-db")]
        if let Some(context_db) = &self.context_db {
            let context = sqlx::query("SELECT id FROM cognitive_contexts WHERE id = $1 FOR UPDATE")
                .bind(target_context_id)
                .fetch_optional(&mut *tx)
                .await?;
            if context.is_none() {
                return Err(format!("Context '{target_context_id}' 不存在").into());
            }
            let current = context_db
                .load_projection_in_transaction(&mut tx, target_context_id)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Context '{}' 缺少待写入的初始 PostgreSQL ContextDB Mind",
                        target_context_id
                    )
                })?;
            if current.revision != 0 || current.head_event_id.is_some() {
                tx.rollback().await?;
                return Ok(ContextStateCommit::Conflict {
                    current_revision: Some(current.revision),
                });
            }
            let next_projection = NewMindProjection {
                context_id: target_context_id.to_string(),
                revision: 0,
                state: state_value.clone(),
                state_hash: next_commitment.state_hash().to_string(),
                head_event_id: Some(event.id.clone()),
                recall_documents: Vec::new(),
            };
            let committed = context_db
                .sync_projection_in_transaction(&mut tx, &next_projection, parse_time(&now)?)
                .await?;
            let context = sqlx::query(
                r#"UPDATE cognitive_contexts
                   SET seed_context_id = $1, seed_context_version = $2,
                       seed_snapshot_hash = $3, seed_projection = $4, updated_at = $5
                   WHERE id = $6 AND seed_context_id IS NULL"#,
            )
            .bind(source_context_id)
            .bind(i64::try_from(source_version)?)
            .bind(source_state_hash)
            .bind(projection_kind)
            .bind(&now)
            .bind(target_context_id)
            .execute(&mut *tx)
            .await?;
            if context.rows_affected() != 1 {
                return Err("目标 Context 已存在 seed provenance，拒绝覆盖".into());
            }
            append_event_in_tx(&mut tx, event).await?;
            for document in recall_documents {
                enqueue_recall_document_in_tx(&mut tx, document).await?;
            }
            insert_snapshot_in_tx(&mut tx, &next_projection, &event.id, &now).await?;
            tx.commit().await?;
            return Ok(ContextStateCommit::Committed {
                head: crate::context_store::ContextStateHead {
                    context_id: committed.context_id,
                    revision: committed.revision,
                    state_hash: committed.state_hash,
                    head_event_id: committed.head_event_id,
                    updated_at: committed.updated_at,
                },
            });
        }
        let head = sqlx::query(
            r#"UPDATE context_heads SET projection_hash = $1, head_event_id = $2, updated_at = $3
               WHERE context_id = $4 AND revision = 0 AND head_event_id IS NULL"#,
        )
        .bind(next_commitment.state_hash())
        .bind(&event.id)
        .bind(&now)
        .bind(target_context_id)
        .execute(&mut *tx)
        .await?;
        if head.rows_affected() != 1 {
            tx.rollback().await?;
            let current = sqlx::query_scalar::<_, i64>(
                "SELECT revision FROM context_heads WHERE context_id = $1",
            )
            .bind(target_context_id)
            .fetch_optional(&self.pool)
            .await?
            .map(u64::try_from)
            .transpose()?;
            return Ok(ContextStateCommit::Conflict {
                current_revision: current,
            });
        }
        let projection = sqlx::query(
            r#"UPDATE mind_projections SET state_json = $1, state_hash = $2, updated_at = $3
               WHERE context_id = $4 AND revision = 0"#,
        )
        .bind(&state_value)
        .bind(next_commitment.state_hash())
        .bind(&now)
        .bind(target_context_id)
        .execute(&mut *tx)
        .await?;
        if projection.rows_affected() != 1 {
            return Err("Seed Mind Projection 与 Context head 不一致".into());
        }
        let context = sqlx::query(
            r#"UPDATE cognitive_contexts SET seed_context_id = $1, seed_context_version = $2,
                      seed_snapshot_hash = $3, seed_projection = $4, updated_at = $5
               WHERE id = $6 AND seed_context_id IS NULL"#,
        )
        .bind(source_context_id)
        .bind(i64::try_from(source_version)?)
        .bind(source_state_hash)
        .bind(projection_kind)
        .bind(&now)
        .bind(target_context_id)
        .execute(&mut *tx)
        .await?;
        if context.rows_affected() != 1 {
            return Err("目标 Context 已存在 seed provenance，拒绝覆盖".into());
        }
        append_event_in_tx(&mut tx, event).await?;
        for document in recall_documents {
            enqueue_recall_document_in_tx(&mut tx, document).await?;
        }
        let next_projection = NewMindProjection {
            context_id: target_context_id.to_string(),
            revision: 0,
            state: state_value,
            state_hash: next_commitment.state_hash().to_string(),
            head_event_id: Some(event.id.clone()),
            recall_documents: Vec::new(),
        };
        insert_snapshot_in_tx(&mut tx, &next_projection, &event.id, &now).await?;
        let committed = get_projection(&mut *tx, target_context_id)
            .await?
            .ok_or("Seed 提交后 PostgreSQL Mind Projection 不完整")?;
        tx.commit().await?;
        Ok(ContextStateCommit::Committed {
            head: crate::context_store::ContextStateHead {
                context_id: committed.context_id,
                revision: committed.revision,
                state_hash: committed.state_hash,
                head_event_id: committed.head_event_id,
                updated_at: committed.updated_at,
            },
        })
    }
}

fn postgres_thread_source_query<'a>(
    context_id: &'a str,
    pairs: &'a [(String, String)],
    event_type: &'a str,
    limit: usize,
) -> QueryBuilder<'a, Postgres> {
    let mut builder = QueryBuilder::<Postgres>::new("WITH selected_sources(thread_id,topic) AS (");
    builder.push_values(pairs, |mut row, (thread, topic)| {
        row.push_bind(thread.as_str()).push_bind(topic.as_str());
    });
    builder.push(") SELECT e.sequence,e.thread_id,e.id,e.timestamp,e.actor,e.type,e.topic,e.payload \
                FROM selected_sources AS selected CROSS JOIN LATERAL (\
                SELECT sequence,thread_id,id,timestamp,actor,type,topic,payload FROM events WHERE context_id = ")
                .push_bind(context_id)
                .push(" AND thread_id = selected.thread_id AND type = ").push_bind(event_type)
                .push(" AND topic = selected.topic ORDER BY sequence DESC LIMIT ").push_bind(limit.clamp(1,129) as i64)
                .push(") AS e");
    builder
}

#[cfg(test)]
mod tests {
    use super::parse_time;

    #[tokio::test]
    #[ignore = "requires a dedicated PostgreSQL test database"]
    async fn product_read_pages_postgres() {
        use super::PostgresStore;
        use sqlx::{Execute, Row};
        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
        let schema = format!(
            "morphz_product_pages_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let admin = sqlx::PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let sep = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
        let store = PostgresStore::new(&scoped, 4).await.unwrap();
        crate::memory::product_page::tests::fixture!(sqlx::Postgres, &store);
        sqlx::query("ANALYZE threads,thread_activations,execution_jobs,events")
            .execute(&store.pool)
            .await
            .unwrap();
        for (name, mut query) in crate::memory::product_page::tests::plans!(sqlx::Postgres) {
            let mut built = query.build();
            let args = built.take_arguments().unwrap().unwrap();
            let row = sqlx::query_with(
                &format!("EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) {}", built.sql()),
                args,
            )
            .fetch_one(&store.pool)
            .await
            .unwrap();
            let plan: serde_json::Value = row.get(0);
            eprintln!("{name}: {plan}");
            fn check(node: &serde_json::Value, name: &str) {
                if node["Relation Name"] == "threads" {
                    assert_ne!(node["Node Type"], "Seq Scan", "{name}: {node}");
                }
                if matches!(
                    node["Relation Name"].as_str(),
                    Some("threads" | "thread_activations" | "execution_jobs" | "events")
                ) {
                    assert!(
                        node["Actual Rows"].as_u64().unwrap_or(0)
                            + node["Rows Removed by Filter"].as_u64().unwrap_or(0)
                            <= 16,
                        "{name} read beyond the selected page: {node}"
                    );
                }
                if let Some(children) = node["Plans"].as_array() {
                    for child in children {
                        check(child, name);
                    }
                }
            }
            check(&plan[0]["Plan"], name);
        }
        crate::memory::product_page::tests::contracts!(sqlx::Postgres, &store);
        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }

    #[tokio::test]
    #[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
    async fn message_claim_locks_session_before_principal_binding_postgres() {
        use super::*;
        use crate::memory::{
            DeliveryIngressStore, MessageClaim, MessageDispatchMode, NewAgent, NewCognitiveContext,
            NewPrincipal, NewSession, SessionDirectoryStore, SessionMountKind,
        };
        use serde_json::json;
        use std::{sync::Arc, time::Duration};
        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
        let schema = format!(
            "morphz_claim_order_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let admin = PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let separator = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic%20-capplication_name%3D{schema}");
        let store = Arc::new(PostgresStore::new(&scoped, 4).await.unwrap());
        store
            .create_agent(NewAgent {
                id: "lock-agent".into(),
                title: "TEST".into(),
                root_context_id: "lock-context".into(),
            })
            .await
            .unwrap();
        store
            .create_context(NewCognitiveContext {
                id: "lock-context".into(),
                agent_id: "lock-agent".into(),
                title: "TEST".into(),
            })
            .await
            .unwrap();
        store
            .create_session(NewSession {
                id: "lock-session".into(),
                agent_id: "lock-agent".into(),
                context_id: "lock-context".into(),
                parent_session_id: None,
                title: "TEST".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        store
            .ensure_principal(NewPrincipal {
                id: "lock-principal".into(),
                provider_id: "TEST".into(),
                assurance: "verified".into(),
                display_name: None,
            })
            .await
            .unwrap();
        store
            .bind_session_principal("lock-session", "lock-principal")
            .await
            .unwrap();
        for (index, mode) in [MessageDispatchMode::Parallel, MessageDispatchMode::FollowUp]
            .into_iter()
            .enumerate()
        {
            let mut blocker = store.pool.begin().await.unwrap();
            let blocker_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                .fetch_one(&mut *blocker)
                .await
                .unwrap();
            sqlx::query("SELECT id FROM sessions WHERE id='lock-session' FOR UPDATE")
                .execute(&mut *blocker)
                .await
                .unwrap();
            let event = Event::new(format!("lock-event-{index}"),"TEST".into(),crate::event::TYPE_USER_MESSAGE.into(),"chat/user_message".into(),json!({"context_id":"lock-context","session_id":"lock-session","principal_id":"lock-principal","text":"TEST"}).as_object().unwrap().clone());
            let claimant = Arc::clone(&store);
            let claim = tokio::spawn(async move {
                claimant
                    .claim_message(
                        "lock-session",
                        &format!("lock-client-{index}"),
                        &event,
                        mode,
                    )
                    .await
            });
            // Observe the real database wait instead of sleeping and hoping the
            // claimant has reached its locking statement.
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let waiting: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(pid)))").bind(&schema).bind(blocker_pid).fetch_one(&admin).await.unwrap();
                    if waiting { break; }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }).await.expect("the claim must reach the held Session lock");
            sqlx::query("SET LOCAL lock_timeout='200ms'")
                .execute(&mut *blocker)
                .await
                .unwrap();
            let binding_write = sqlx::query("UPDATE session_principal_bindings SET bound_at=bound_at WHERE session_id='lock-session' AND principal_id='lock-principal'").execute(&mut *blocker).await;
            assert!(binding_write.is_ok(),"a Session-blocked claimant must not already hold its principal binding: {binding_write:?}");
            blocker.commit().await.unwrap();
            let result = tokio::time::timeout(Duration::from_secs(3), claim)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(
                matches!(result, MessageClaim::Accepted { .. }),
                "{result:?}"
            );
        }
        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }

    #[tokio::test]
    #[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
    async fn thread_projection_dependencies_seek_current_edges_postgres() {
        use super::*;
        use crate::scheduler::SchedulerDependencyStore;
        let url =
            std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL URL required");
        let schema = format!(
            "morphz_dep_projection_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let admin = PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let separator = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
        let store = PostgresStore::new(&scoped, 4).await.unwrap();
        sqlx::query(r#"WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000)
            INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,metadata_json,created_at,updated_at)
            SELECT 'history-'||n,'thread','selected',1,'resource','history-'||n,1,TRUE,'pending','{}','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z' FROM counter"#).execute(&store.pool).await.unwrap();
        // A tiny pending-group inventory legitimately favors a global partial
        // index. Exercise the real adversarial boundary instead: thousands of
        // unrelated pending groups must still seek this exact owner's index.
        sqlx::query(r#"WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000)
            INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,metadata_json,created_at,updated_at)
            SELECT 'unrelated-pending-'||n,'thread','unrelated-owner-'||n,1,'thread_group','unrelated-group-'||n,1,TRUE,'pending','{}','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z' FROM counter"#).execute(&store.pool).await.unwrap();
        for (id, owner, generation, kind, status, required) in [
            (
                "current-resource",
                "selected",
                2,
                "resource",
                "pending",
                true,
            ),
            (
                "current-group",
                "selected",
                2,
                "thread_group",
                "pending",
                true,
            ),
            ("old-group", "selected", 1, "thread_group", "pending", false),
            ("old-resource", "selected", 1, "resource", "pending", true),
            (
                "current-optional",
                "selected",
                2,
                "resource",
                "pending",
                false,
            ),
            (
                "current-satisfied",
                "selected",
                2,
                "resource",
                "satisfied",
                true,
            ),
            ("foreign", "foreign", 2, "resource", "pending", true),
        ] {
            let mut query=sqlx::QueryBuilder::<sqlx::Postgres>::new("INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,created_at,updated_at) ");
            query.push_values(
                [(id, owner, generation, kind, status, required)],
                |mut row, (id, owner, generation, kind, status, required)| {
                    row.push_bind(id)
                        .push_bind("thread")
                        .push_bind(owner)
                        .push_bind(generation as i64)
                        .push_bind(kind)
                        .push_bind(id)
                        .push_bind(1_i64)
                        .push_bind(required)
                        .push_bind(status)
                        .push_bind("2026-11-01T00:00:00Z")
                        .push_bind("2026-11-01T00:00:00Z");
                },
            );
            query.build().execute(&store.pool).await.unwrap();
        }
        let mut owners = (0..129)
            .map(|n| (format!("absent-{n}"), 2_u64))
            .collect::<Vec<_>>();
        owners.insert(0, ("selected".into(), 2));
        owners.push(("selected".into(), 2));
        let edges = store
            .list_thread_projection_dependencies(&owners)
            .await
            .unwrap();
        assert_eq!(
            edges
                .iter()
                .map(|edge| edge.id.as_str())
                .collect::<Vec<_>>(),
            vec!["current-group", "current-resource", "old-group"]
        );
        let later = store
            .list_thread_projection_dependencies(&[("selected".into(), 3)])
            .await
            .unwrap();
        assert_eq!(later.iter().map(|edge|edge.id.as_str()).collect::<Vec<_>>(),vec!["current-group","old-group"],"old group edges remain available for invariant diagnostics; no current resource is borrowed across generations");
        assert!(store
            .list_thread_projection_dependencies(&[])
            .await
            .unwrap()
            .is_empty());

        sqlx::query("ANALYZE scheduler_dependencies")
            .execute(&store.pool)
            .await
            .unwrap();
        let pair = [("selected".into(), 2_i64)];
        let builder = super::scheduler::thread_projection_dependencies_query(&pair);
        let plan: serde_json::Value =
            sqlx::query_scalar(&format!("EXPLAIN (ANALYZE, FORMAT JSON) {}", builder.sql()))
                .bind("selected")
                .bind(2_i64)
                .fetch_one(&store.pool)
                .await
                .unwrap();
        fn dependency_scans<'a>(
            node: &'a serde_json::Value,
            scans: &mut Vec<&'a serde_json::Value>,
        ) {
            if node["Relation Name"] == "scheduler_dependencies" {
                scans.push(node);
            }
            for child in node["Plans"].as_array().into_iter().flatten() {
                dependency_scans(child, scans);
            }
        }
        let mut scans = Vec::new();
        dependency_scans(&plan[0]["Plan"], &mut scans);
        assert_eq!(scans.len(), 2, "{plan}");
        assert!(
            scans.iter().all(|scan| {
                scan["Node Type"] == "Index Scan"
                    && scan["Index Cond"]
                        .as_str()
                        .is_some_and(|condition| condition.contains("owner_id"))
                    && scan["Actual Rows"].as_u64().is_some_and(|rows| rows <= 2)
                    && scan["Rows Removed by Filter"].as_u64().unwrap_or(0) == 0
            }),
            "both branches must seek only the selected edges: {plan}"
        );
        assert!(scans.iter().any(|scan| scan["Index Cond"].as_str().is_some_and(|condition| condition.contains("owner_generation"))), "the required branch must seek the current generation, not filter a lifetime of pending edges: {plan}");
        assert!(
            scans.iter().any(|scan| {
                scan["Index Name"] == "idx_audit_pending_group"
                    || (scan["Index Name"] == "idx_pg_scheduler_thread_pending_projection"
                        && scan["Index Cond"]
                            .as_str()
                            .is_some_and(|condition| condition.contains("dependency_kind")))
            }),
            "the group branch must seek its owner within a pending-group index: {plan}"
        );
        assert!(!plan.to_string().contains("Seq Scan"), "{plan}");
        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }

    #[tokio::test]
    #[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
    async fn thread_event_sources_seek_each_topic_before_limit_postgres() {
        use super::*;
        let url =
            std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL URL required");
        let schema = format!(
            "morphz_source_tails_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let admin = PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let separator = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
        let store = PostgresStore::new(&scoped, 4).await.unwrap();
        sqlx::query(r#"INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,thread_id,payload)
            SELECT 'source-'||n, CASE WHEN n%2=0 THEN '2026-01-01T00:00:00Z' ELSE '2026-12-01T00:00:00Z' END,
              'TEST', CASE WHEN n%13=0 THEN 'other-type' ELSE 'runtime_control' END,
              CASE WHEN n%17=0 THEN 'other-topic' WHEN n%3=0 THEN 'topic-999' ELSE 'topic-000' END,
              CASE WHEN n%11=0 THEN 'foreign-context' ELSE 'source-context' END, 'source-session',
              CASE WHEN n%100=0 THEN 'thread-a' WHEN n%100=1 THEN 'thread-b' ELSE 'noise-thread' END,
              jsonb_build_object('text',repeat('前',1024)) FROM generate_series(1,8000) AS n"#)
            .execute(&store.pool).await.unwrap();
        sqlx::query("ANALYZE events")
            .execute(&store.pool)
            .await
            .unwrap();
        let mut topics = (0..129)
            .map(|n| format!("topic-{n:03}"))
            .collect::<Vec<_>>();
        topics.push("topic-999".into());
        topics.push("topic-000".into());
        let topics = topics.iter().map(String::as_str).collect::<Vec<_>>();
        let ids = vec!["thread-a".into(), "thread-b".into(), "thread-a".into()];
        let events = store
            .list_thread_event_sources("source-context", &ids, "runtime_control", &topics, 7)
            .await
            .unwrap();
        let mut expected = Vec::new();
        for remainder in [0, 1] {
            expected.extend(
                (1..=8000)
                    .rev()
                    .filter(|n| n % 100 == remainder && n % 11 != 0 && n % 13 != 0 && n % 17 != 0)
                    .take(7),
            );
        }
        expected.sort_unstable();
        assert_eq!(
            events.iter().map(|e| e.id.clone()).collect::<Vec<_>>(),
            expected
                .iter()
                .map(|n| format!("source-{n}"))
                .collect::<Vec<_>>()
        );
        assert_eq!(events.len(), 14);
        let pair = [("thread-a".into(), "topic-000".into())];
        let builder = postgres_thread_source_query("source-context", &pair, "runtime_control", 7);
        let explain = format!("EXPLAIN (FORMAT JSON) {}", builder.sql());
        let plan: JsonValue = sqlx::query_scalar(&explain)
            .bind("thread-a")
            .bind("topic-000")
            .bind("source-context")
            .bind("runtime_control")
            .bind(7_i64)
            .fetch_one(&store.pool)
            .await
            .unwrap();
        let plan = plan.to_string();
        assert!(
            plan.contains("idx_pg_events_context_thread_type_topic_sequence"),
            "{plan}"
        );
        assert!(
            !plan.contains("Seq Scan") && !plan.contains("WindowAgg") && !plan.contains("Sort"),
            "{plan}"
        );
        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }

    #[test]
    fn parses_legacy_postgres_timestamp_text_and_rfc3339() {
        let legacy = parse_time("2026-07-22 01:01:28.08005+00").unwrap();
        let canonical = parse_time("2026-07-22T01:01:28.080050Z").unwrap();

        assert_eq!(legacy, canonical);
    }
    #[tokio::test]
    #[ignore = "requires dedicated PostgreSQL test database"]
    async fn runtime_directory_keyset_pages_postgres() {
        use super::PostgresStore;
        use crate::memory::EventStore;
        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
        let schema = format!(
            "morphz_directory_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let admin = sqlx::PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let sep = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
        let store = PostgresStore::new(&scoped, 4).await.unwrap();
        {
            use crate::memory::EventStore;
            let mut changes = store.subscribe_event_changes().unwrap();
            let peer = sqlx::PgPool::connect(&scoped).await.unwrap();
            let mut transaction = peer.begin().await.unwrap();
            sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('notification-commit','2026-11-01T00:00:00Z','fixture','test','test/change','{}')").execute(&mut *transaction).await.unwrap();
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(50), changes.changed())
                    .await
                    .is_err(),
                "an uncommitted write is not a change receipt"
            );
            transaction.commit().await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(3), changes.changed())
                .await
                .unwrap()
                .unwrap();
            changes.borrow_and_update();
            let mut rollback = peer.begin().await.unwrap();
            sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('notification-rollback','2026-11-01T00:00:00Z','fixture','test','test/change','{}')").execute(&mut *rollback).await.unwrap();
            rollback.rollback().await.unwrap();
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(50), changes.changed())
                    .await
                    .is_err(),
                "rolled back Event must not wake a committed tail"
            );
            let pid: i32 =
                sqlx::query_scalar("SELECT pid FROM pg_stat_activity WHERE application_name=$1")
                    .bind(format!("morphz-store-{schema}"))
                    .fetch_one(&peer)
                    .await
                    .unwrap();
            sqlx::query("SELECT pg_terminate_backend($1)")
                .bind(pid)
                .execute(&peer)
                .await
                .unwrap();
            sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('notification-gap','2026-11-01T00:00:00Z','fixture','test','test/change','{}')").execute(&peer).await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(5), changes.changed())
                .await
                .unwrap()
                .unwrap();
            let recovered = store
                .query(crate::memory::QueryFilter {
                    event_id: Some("notification-gap".into()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(
                recovered.len(),
                1,
                "reconnect must wake a bounded durable gap read even if a notification was missed"
            );
            peer.close().await;
        }

        use crate::memory::{RuntimeDirectoryKind, RuntimeDirectoryQuery, SessionDirectoryStore};
        store
            .ensure_agent(crate::memory::NewAgent {
                id: "dir-agent".into(),
                title: "TEST directory".into(),
                root_context_id: "dir-a".into(),
            })
            .await
            .unwrap();
        for id in ["dir-a", "dir-b"] {
            store
                .ensure_context(crate::memory::NewCognitiveContext {
                    id: id.into(),
                    agent_id: "dir-agent".into(),
                    title: id.into(),
                })
                .await
                .unwrap();
        }
        for id in ["dir-human-a", "dir-human-b"] {
            store
                .ensure_principal(crate::memory::NewPrincipal {
                    id: id.into(),
                    provider_id: "test".into(),
                    assurance: "test".into(),
                    display_name: None,
                })
                .await
                .unwrap();
        }
        let mut expected = Vec::new();
        for i in 0..105 {
            let id = format!("s-{i:04}");
            let context = if i % 3 == 0 { "dir-b" } else { "dir-a" };
            let principal = if i % 2 == 0 {
                "dir-human-a"
            } else {
                "dir-human-b"
            };
            store
                .create_session_for_principal(
                    crate::memory::NewSession {
                        id: id.clone(),
                        agent_id: "dir-agent".into(),
                        context_id: context.into(),
                        parent_session_id: None,
                        title: id.clone(),
                        mount_kind: crate::memory::SessionMountKind::ExistingContext,
                    },
                    principal,
                )
                .await
                .unwrap();
            if i % 7 == 0 {
                let mut query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
                    "UPDATE sessions SET status='archived' WHERE id=",
                );
                query
                    .push_bind(&id)
                    .build()
                    .execute(&store.pool)
                    .await
                    .unwrap();
            } else if principal == "dir-human-a" && context == "dir-a" {
                expected.push(id);
            }
        }
        sqlx::query("WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000) INSERT INTO sessions(id,agent_id,context_id,title,status,context_sharing,created_at,updated_at,last_activity_at,mount_kind) SELECT 'a-noise-'||n,'dir-agent','dir-a','noise','archived','shared','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','existing_context' FROM counter").execute(&store.pool).await.unwrap();

        sqlx::query("INSERT INTO session_principal_bindings(session_id,principal_id,bound_at) SELECT id,'dir-human-b','2026-11-01T00:00:00Z' FROM sessions WHERE id LIKE 'a-noise-%'").execute(&store.pool).await.unwrap();
        sqlx::query(
            "UPDATE sessions SET last_activity_at='2026-11-01T01:02:03.100Z' WHERE id LIKE 's-%'",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE cognitive_contexts SET updated_at='2026-11-01T01:02:03.100Z' WHERE id LIKE 'dir-%'").execute(&store.pool).await.unwrap();
        let seed = "x".repeat(1024 * 1024);
        let mut update = sqlx::QueryBuilder::<sqlx::Postgres>::new(
            "UPDATE cognitive_contexts SET seed_projection=",
        );
        update
            .push_bind(&seed)
            .push(" WHERE id='dir-a'")
            .build()
            .execute(&store.pool)
            .await
            .unwrap();
        let mut request = RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Sessions,
            include_archived: false,
            identity_order: false,
            cursor: None,
            limit: 7,
            principal_id: Some("dir-human-a".into()),
            context_id: Some("dir-a".into()),
            agent_id: None,
            ids: None,
        };
        let mut seen = Vec::new();
        loop {
            let page = store
                .read_runtime_directory_page(request.clone())
                .await
                .unwrap();
            assert!(page.sessions.len() <= 7);
            assert!(page.sessions.iter().all(|row| row.context_id == "dir-a"
                && row.status == crate::memory::SessionStatus::Active));
            seen.extend(page.sessions.iter().map(|row| row.id.clone()));
            if !page.has_more {
                assert!(page.next_cursor.is_none());
                break;
            }
            let cursor = page.next_cursor.unwrap();
            assert!(request
                .cursor
                .as_ref()
                .is_none_or(|previous| previous != &cursor));
            request.cursor = Some(cursor);
        }
        assert_eq!(seen,expected,"complete authorized continuation, no duplicates, archived/foreign rows never consume the page");
        let first = store
            .read_runtime_directory_page(RuntimeDirectoryQuery {
                kind: RuntimeDirectoryKind::Contexts,
                include_archived: true,
                limit: 1,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(first.contexts.len(), 1);
        assert!(first.has_more);
        assert!(
            first.contexts[0].seed_projection.is_none(),
            "directory does not transfer large seed bodies"
        );
        let second = store
            .read_runtime_directory_page(RuntimeDirectoryQuery {
                kind: RuntimeDirectoryKind::Contexts,
                include_archived: true,
                limit: 1,
                cursor: first.next_cursor,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(second.contexts[0].id, "dir-b");
        assert!(!second.has_more);
        assert_eq!(
            store
                .get_context("dir-a")
                .await
                .unwrap()
                .unwrap()
                .seed_projection
                .as_deref(),
            Some(seed.as_str()),
            "full exact object retained"
        );
        let forbidden = RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Contexts,
            principal_id: Some("dir-human-a".into()),
            limit: 5,
            ..Default::default()
        };
        assert!(store.read_runtime_directory_page(forbidden).await.is_err());
        request.cursor = Some(String::new());
        assert!(store
            .read_runtime_directory_page(request.clone())
            .await
            .is_err());
        request.cursor = Some(
            crate::memory::directory::DirectoryCursor {
                sort_at: "1900-01-01T00:00:00Z".into(),
                id: "zzzz".into(),
            }
            .encode(),
        );
        let empty = store
            .read_runtime_directory_page(request.clone())
            .await
            .unwrap();
        assert!(empty.sessions.is_empty() && !empty.has_more);
        request.cursor = Some(
            crate::memory::directory::DirectoryCursor {
                sort_at: "2026-11-01T01:02:03.100Z".into(),
                id: "s-0020".into(),
            }
            .encode(),
        );

        sqlx::query("ANALYZE sessions")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ANALYZE session_principal_bindings")
            .execute(&store.pool)
            .await
            .unwrap();
        use sqlx::Execute;
        let mut query =
            crate::memory::directory::directory_query!(sqlx::Postgres, &request, true).unwrap();
        let plan_sql = format!("EXPLAIN (FORMAT JSON) {}", query.sql());
        let args = query.build().take_arguments().unwrap().unwrap();
        let plan: serde_json::Value = sqlx::query_scalar_with(&plan_sql, args)
            .fetch_one(&store.pool)
            .await
            .unwrap();
        let plan = plan.to_string();
        assert!(!plan.contains("Seq Scan"), "{plan}");

        crate::memory::directory::tests::lifecycle!(&store);
        crate::memory::directory::tests::related_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::approval_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::scoped_pending_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::session_priority!(sqlx::Postgres, &store);
        crate::memory::directory::tests::inspection_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::schedule_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::activity_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::delegation_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::job_header_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::scalar_authority_heads!(sqlx::Postgres, &store);
        // Two independent transactions must stay concurrent, yet a late
        // commit below an accepted sequence must remain an exact indexed seek.
        let initial = store.event_tail_checkpoint().await.unwrap();
        let mut late = store.pool.begin().await.unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('tail-late','2026-11-01T00:00:00Z','TEST','test','test/tail','{}')").execute(&mut *late).await.unwrap();
        store
            .append(crate::event::Event::new(
                "tail-newer".into(),
                "TEST".into(),
                "test".into(),
                "test/tail".into(),
                Default::default(),
            ))
            .await
            .unwrap();
        let page = store.read_event_tail_page(&initial, 7).await.unwrap();
        assert_eq!(
            page.records
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            vec!["tail-newer"]
        );
        let checkpoint = store.event_tail_checkpoint().await.unwrap();
        late.commit().await.unwrap();
        for mut cursor in [page.next, checkpoint] {
            let mut seen = Vec::new();
            for _ in 0..8 {
                let page = store.read_event_tail_page(&cursor, 7).await.unwrap();
                seen.extend(page.records.iter().map(|r| r.id.clone()));
                cursor = page.next;
                if !page.has_more {
                    break;
                }
            }
            assert_eq!(
                seen,
                vec!["tail-late"],
                "a sequence head is not a commit visibility boundary"
            );
        }
        let mut late = store.pool.begin().await.unwrap();
        sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25) INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'tail-many-'||CAST(i AS TEXT),'2026-11-01T00:00:00Z','TEST','test','test/tail','{}' FROM n").execute(&mut *late).await.unwrap();
        store
            .append(crate::event::Event::new(
                "tail-after-many".into(),
                "TEST".into(),
                "test".into(),
                "test/tail".into(),
                Default::default(),
            ))
            .await
            .unwrap();
        let mut cursor = store.event_tail_checkpoint().await.unwrap();
        late.commit().await.unwrap();
        let mut seen = std::collections::HashSet::new();
        for _ in 0..12 {
            let page = store.read_event_tail_page(&cursor, 7).await.unwrap();
            assert!(page.records.len() <= 7);
            for row in page.records {
                assert!(seen.insert(row.id));
            }
            cursor = page.next;
            if !page.has_more {
                break;
            }
        }
        assert_eq!(seen.len(), 25);
        let mut rollback = store.pool.begin().await.unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('tail-aborted','2026-11-01T00:00:00Z','TEST','test','test/tail','{}')").execute(&mut *rollback).await.unwrap();
        let mut cursor = store.event_tail_checkpoint().await.unwrap();
        rollback.rollback().await.unwrap();
        for _ in 0..4 {
            let page = store.read_event_tail_page(&cursor, 7).await.unwrap();
            assert!(page.records.is_empty());
            cursor = page.next;
            if !page.has_more {
                break;
            }
        }
        assert!(cursor.transactions.is_empty());

        crate::memory::directory::tests::terminal_catalog_pages!(sqlx::Postgres, &store);
        crate::memory::directory::tests::identity_recovery!(sqlx::Postgres, &store, true);
        crate::memory::directory::tests::transfer_recovery!(sqlx::Postgres, &store, true);
        crate::memory::directory::tests::scheduler_recovery_pages!(
            sqlx::Postgres,
            &store,
            crate::memory::recovery::postgres_scheduler_indexes
        );
        // The fixture inserts large current/retained inventories and then
        // changes their native principals. Do not let the plan contract depend
        // on whether autovacuum sampled a half-built fixture on this runner.
        // Keep the same row/sort bounds and use the planner's normal settings.
        // Include Schedules explicitly: fresh status/bucket statistics exposed
        // a bitmap intersection and an unbounded live-row sort. Depending on
        // autovacuum to reach this state made that regression intermittent.
        sqlx::query("ANALYZE approval_requests, execution_jobs, sessions, session_principal_bindings, threads, thread_activations, schedules")
            .execute(&store.pool)
            .await
            .unwrap();
        for (name, mut query) in crate::memory::directory::tests::plan_cases!(sqlx::Postgres) {
            use sqlx::{Execute, Row};
            let mut built = query.build();
            let args = built.take_arguments().unwrap().unwrap();
            let row = sqlx::query_with(
                &format!("EXPLAIN(ANALYZE,FORMAT JSON) {}", built.sql()),
                args,
            )
            .fetch_one(&store.pool)
            .await
            .unwrap();
            let plan: serde_json::Value = row.get(0);
            fn check(node: &serde_json::Value, name: &str) {
                if node["Node Type"] == "Sort" {
                    let inputs = node["Plans"][0]["Actual Rows"].as_u64().unwrap();
                    assert!(inputs <= 16, "{name} sorted an unbounded input: {node}");
                }
                if matches!(
                    node["Relation Name"].as_str(),
                    Some("approval_requests" | "schedules" | "threads" | "sessions")
                ) {
                    assert_ne!(node["Node Type"], "Seq Scan", "{name}: {node}");
                }
                if node["Relation Name"] == "schedules" {
                    assert!(
                        node["Actual Rows"].as_u64().unwrap() <= 8,
                        "{name} read beyond the Schedule page: {node}"
                    );
                }
                if let Some(children) = node["Plans"].as_array() {
                    for child in children {
                        check(child, name);
                    }
                }
            }
            check(&plan[0]["Plan"], name);
            assert!(
                plan[0]["Plan"]["Actual Rows"].as_u64().unwrap() <= 8,
                "{name}: {plan}"
            );
        }
        {
            use sqlx::{Execute, Row};
            let key = crate::memory::directory::DirectoryCursor {
                sort_at: "2026-11-01T01:02:03.100Z".into(),
                id: "approval-zz".into(),
            }
            .encode();
            let mut query = crate::memory::approval_page::pending_query!(
                sqlx::Postgres,
                Some(key.as_str()),
                7usize
            )
            .unwrap();
            let mut built = query.build();
            let arguments = built.take_arguments().unwrap().unwrap();
            sqlx::query("ANALYZE approval_requests")
                .execute(&store.pool)
                .await
                .unwrap();
            let explain = format!("EXPLAIN (ANALYZE, FORMAT JSON) {}", built.sql());
            let row = sqlx::query_with(&explain, arguments)
                .fetch_one(&store.pool)
                .await
                .unwrap();
            let plan = row.get::<serde_json::Value, _>(0).to_string();
            fn bounded_rows(node: &serde_json::Value) -> Option<u64> {
                match node["Node Type"].as_str()? {
                    "Limit" => node["Plan Rows"].as_u64(),
                    "Sort" | "Subquery Scan" => bounded_rows(&node["Plans"][0]),
                    "Append" | "Merge Append" => node["Plans"]
                        .as_array()?
                        .iter()
                        .try_fold(0u64, |sum, child| Some(sum + bounded_rows(child)?)),
                    _ => None,
                }
            }
            fn check_sorts(node: &serde_json::Value) {
                if node["Node Type"] == "Sort" {
                    assert!(bounded_rows(&node["Plans"][0]).is_some_and(|rows|rows<=16),"a pending sort may merge only the two independently limited branches: {node}");
                }
                if let Some(children) = node["Plans"].as_array() {
                    for child in children {
                        check_sorts(child);
                    }
                }
            }
            let parsed: serde_json::Value = serde_json::from_str(&plan).unwrap();
            check_sorts(&parsed[0]["Plan"]);
            // PostgreSQL may select the pre-existing full index instead of
            // its pending-only equivalent. Check the physical seek and the
            // executed row budget, not one particular index name.
            fn check_seeks(node: &serde_json::Value) -> usize {
                assert_ne!(node["Node Type"], "Seq Scan", "{node}");
                let mut found = 0;
                if node["Relation Name"] == "approval_requests" {
                    assert_eq!(node["Node Type"], "Index Scan", "{node}");
                    assert_eq!(node["Scan Direction"], "Forward", "{node}");
                    let condition = node["Index Cond"].as_str().unwrap();
                    assert!(
                        condition.contains("status =")
                            && condition.contains("ROW(created_at, id) >"),
                        "{node}"
                    );
                    assert!(node["Actual Rows"].as_u64().unwrap() <= 8, "{node}");
                    assert_eq!(
                        node["Rows Removed by Filter"].as_u64().unwrap_or(0),
                        0,
                        "{node}"
                    );
                    found += 1;
                }
                if let Some(children) = node["Plans"].as_array() {
                    for child in children {
                        found += check_seeks(child);
                    }
                }
                found
            }
            assert_eq!(
                check_seeks(&parsed[0]["Plan"]),
                2,
                "both pending statuses must seek independently"
            );
        }

        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }
    #[tokio::test]
    #[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
    async fn session_text_timeline_pages_seek_past_metadata_postgres() {
        use super::*;
        use crate::memory::SessionTimelineStore;
        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
        let schema = format!(
            "morphz_text_pages_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let admin = PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let separator = if url.contains('?') { '&' } else { '?' };
        let scoped=format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic%20-capplication_name%3D{schema}");
        let store = PostgresStore::new(&scoped, 4).await.unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'text-page-status-'||i,'2026-11-01T01:00:00Z','Runtime-ProviderRecovery','tool_output','runtime/provider_recovered',jsonb_build_object('session_id','text-page-session','root_turn_id','root','runtime_force_evaluation',true,'dependency_id','dependency','recovery_event_id','recovery') FROM generate_series(0,4095) AS n(i)").execute(&store.pool).await.unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('text-page-one','2026-10-31T01:00:00Z','Human','session_message','chat/user_message','{}'),('text-page-two','2026-10-31T01:01:00Z','Model','session_message','chat/reply','{\"text\":\"readable\"}')").execute(&store.pool).await.unwrap();
        sqlx::query("INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final) SELECT 'text-page-session',id,id,sequence,'root',CASE WHEN topic='runtime/provider_recovered' THEN 1000000+sequence ELSE sequence END,'progress',TRUE FROM events WHERE id LIKE 'text-page-%'").execute(&store.pool).await.unwrap();
        sqlx::query("DROP INDEX idx_pg_session_message_timeline_text_page")
            .execute(&store.pool)
            .await
            .unwrap();
        store.migrate_session_timeline_text_pages().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM session_message_timeline WHERE metadata_only"
            )
            .fetch_one(&store.pool)
            .await
            .unwrap(),
            4096
        );
        let page = store
            .query_session_text_timeline("text-page-session", None, 2)
            .await
            .unwrap();
        assert_eq!(
            page.iter()
                .map(|item| item.entry_id.as_str())
                .collect::<Vec<_>>(),
            ["text-page-one", "text-page-two"]
        );
        let before = super::super::SessionTimelineCursor {
            visible_at_micros: page[0].visible_at_micros,
            entry_id: page[0].entry_id.clone(),
        };
        assert!(store
            .query_session_text_timeline("text-page-session", Some(&before), 2)
            .await
            .unwrap()
            .is_empty());
        assert!(store
            .query_session_timeline("text-page-session", None, 2)
            .await
            .unwrap()
            .iter()
            .all(|item| item.entry_id.starts_with("text-page-status-")));
        assert!(store
            .session_timeline_entry("text-page-session", "text-page-status-4095")
            .await
            .unwrap()
            .is_some());
        sqlx::query("ANALYZE session_message_timeline")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ANALYZE events")
            .execute(&store.pool)
            .await
            .unwrap();
        for has_before in [false, true] {
            let statement = session_timeline_page_statement(false, has_before, true);
            let explain = format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {statement}");
            let mut query = sqlx::query_scalar::<_, JsonValue>(&explain).bind("text-page-session");
            if has_before {
                query = query.bind(before.visible_at_micros).bind(&before.entry_id);
            }
            let plan = query.bind(2_i64).fetch_one(&store.pool).await.unwrap();
            let encoded = serde_json::to_string(&plan).unwrap();
            assert!(
                encoded.contains("idx_pg_session_message_timeline_text_page"),
                "{encoded}"
            );
            fn inspect(node: &JsonValue) {
                if let Some(object) = node.as_object() {
                    if object.get("Relation Name").and_then(JsonValue::as_str)
                        == Some("session_message_timeline")
                    {
                        assert_eq!(
                            object
                                .get("Rows Removed by Filter")
                                .and_then(JsonValue::as_u64)
                                .unwrap_or(0),
                            0,
                            "{node}"
                        );
                        assert!(
                            object
                                .get("Actual Rows")
                                .and_then(JsonValue::as_u64)
                                .unwrap_or(0)
                                <= 2,
                            "{node}"
                        );
                    }
                    if object.get("Relation Name").and_then(JsonValue::as_str) == Some("events") {
                        assert!(
                            object
                                .get("Actual Rows")
                                .and_then(JsonValue::as_u64)
                                .unwrap_or(0)
                                <= 1,
                            "{node}"
                        );
                        assert!(
                            object
                                .get("Actual Loops")
                                .and_then(JsonValue::as_u64)
                                .unwrap_or(0)
                                <= 2,
                            "{node}"
                        );
                        assert!(
                            object
                                .get("Index Cond")
                                .and_then(JsonValue::as_str)
                                .is_some_and(|condition| condition.contains("id =")),
                            "{node}"
                        );
                    }
                    for value in object.values() {
                        inspect(value);
                    }
                } else if let Some(array) = node.as_array() {
                    for value in array {
                        inspect(value);
                    }
                }
            }
            inspect(&plan);
        }
        // The normal writer must classify new rows exactly like the bounded
        // backfill, without suppressing friendly recovery explanations.
        for (id, text) in [
            ("text-page-new-status", None),
            (
                "text-page-readable-status",
                Some("Service resumed; continuing work."),
            ),
        ] {
            let mut payload = serde_json::json!({"session_id":"text-page-session","root_turn_id":"root","runtime_force_evaluation":true,"dependency_id":"dependency","recovery_event_id":"recovery"});
            if let Some(text) = text {
                payload["text"] = serde_json::json!(text);
            }
            store
                .append(Event::new(
                    id.into(),
                    "Runtime-ProviderRecovery".into(),
                    "tool_output".into(),
                    "runtime/provider_recovered".into(),
                    serde_json::from_value(payload).unwrap(),
                ))
                .await
                .unwrap();
        }
        assert!(sqlx::query_scalar::<_, bool>(
            "SELECT metadata_only FROM session_message_timeline WHERE session_id=$1 AND entry_id=$2"
        )
        .bind("text-page-session")
        .bind("text-page-new-status")
        .fetch_one(&store.pool)
        .await
        .unwrap());
        let readable_page = store
            .query_session_text_timeline("text-page-session", None, 3)
            .await
            .unwrap();
        assert_eq!(
            readable_page
                .iter()
                .map(|item| item.entry_id.as_str())
                .collect::<Vec<_>>(),
            [
                "text-page-one",
                "text-page-two",
                "text-page-readable-status"
            ]
        );
        let newest_page = store
            .query_session_text_timeline("text-page-session", None, 2)
            .await
            .unwrap();
        assert_eq!(newest_page, readable_page[1..]);
        let cursor = super::super::SessionTimelineCursor {
            visible_at_micros: newest_page[0].visible_at_micros,
            entry_id: newest_page[0].entry_id.clone(),
        };
        assert_eq!(
            store
                .query_session_text_timeline("text-page-session", Some(&cursor), 2)
                .await
                .unwrap(),
            readable_page[..1]
        );
        store.migrate_session_timeline_text_pages().await.unwrap();
        assert_eq!(
            store
                .query_session_text_timeline("text-page-session", None, 3)
                .await
                .unwrap(),
            readable_page
        );
        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }

    #[tokio::test]
    #[ignore = "requires a dedicated PostgreSQL test database"]
    async fn update_session_concurrent_title_and_isolation_postgres() {
        use super::PostgresStore;
        use crate::memory::{
            NewAgent, NewCognitiveContext, NewSession, SessionContextSharing,
            SessionDirectoryStore, SessionMountKind, SessionUpdate,
        };
        use std::sync::Arc;

        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
        let schema = format!(
            "morphz_session_patch_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let admin = sqlx::PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let sep = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
        let store = Arc::new(PostgresStore::new(&scoped, 4).await.unwrap());
        store
            .create_agent(NewAgent {
                id: "pg-partial-agent".into(),
                title: "Agent".into(),
                root_context_id: "pg-partial-ctx".into(),
            })
            .await
            .unwrap();
        store
            .create_context(NewCognitiveContext {
                id: "pg-partial-ctx".into(),
                agent_id: "pg-partial-agent".into(),
                title: "Context".into(),
            })
            .await
            .unwrap();

        for i in 0..10 {
            let sid = format!("pg-sess-race-{i}");
            store
                .create_session(NewSession {
                    id: sid.clone(),
                    agent_id: "pg-partial-agent".into(),
                    context_id: "pg-partial-ctx".into(),
                    parent_session_id: None,
                    title: format!("Initial-{i}"),
                    mount_kind: SessionMountKind::ExistingContext,
                })
                .await
                .unwrap();
            let s_iso = Arc::clone(&store);
            let s_title = Arc::clone(&store);
            let sid_iso = sid.clone();
            let sid_title = sid.clone();
            let expected_title = format!("Concurrent-{i}");
            let (res_iso, res_title) = tokio::join!(
                async move {
                    s_iso
                        .update_session(
                            &sid_iso,
                            SessionUpdate {
                                context_sharing: Some(SessionContextSharing::Isolated),
                                ..Default::default()
                            },
                        )
                        .await
                },
                async move {
                    s_title
                        .update_session(
                            &sid_title,
                            SessionUpdate {
                                title: Some(expected_title),
                                ..Default::default()
                            },
                        )
                        .await
                }
            );
            assert!(res_iso.unwrap().is_some());
            assert!(res_title.unwrap().is_some());
            let final_session = store.get_session(&sid).await.unwrap().unwrap();
            assert_eq!(final_session.title, format!("Concurrent-{i}"));
            assert_eq!(
                final_session.context_sharing,
                SessionContextSharing::Isolated
            );
        }

        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }
}

#[cfg(test)]
mod discussion_query_tests {
    use super::*;
    #[tokio::test]
    #[ignore = "requires a dedicated MORPHZ_TEST_POSTGRES_URL; CI runs this explicitly"]
    async fn discussion_scope_pages_use_indexed_keyset_postgres() {
        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL")
            .expect("dedicated PostgreSQL test database required");
        let admin = sqlx::PgPool::connect(&url).await.unwrap();
        let schema = format!(
            "discussion_plans_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let scoped = format!(
            "{url}{}options=-csearch_path%3D{schema}",
            if url.contains('?') { '&' } else { '?' }
        );
        let store = PostgresStore::new(&scoped, 4).await.unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'lane-plan-'||i,'2026-11-04T01:00:00Z','Model','session_message','chat/reply',jsonb_build_object('session_id','plans','text','TEST') FROM generate_series(1,8192) i").execute(&store.pool).await.unwrap();
        sqlx::query("INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final,main_visible,lane_id,metadata_only) SELECT 'plans',id,id,sequence,id,sequence,'reply',true,CASE WHEN sequence%1000=0 THEN 1 ELSE 0 END,CASE WHEN sequence%500=0 THEN 'requested' ELSE 'unrelated' END,sequence%2<>0 FROM events WHERE id LIKE 'lane-plan-%'").execute(&store.pool).await.unwrap();
        sqlx::query("ANALYZE session_message_timeline")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ANALYZE events")
            .execute(&store.pool)
            .await
            .unwrap();
        fn inspect(node: &serde_json::Value) {
            if node["Relation Name"] == "session_message_timeline" {
                assert_eq!(
                    node["Rows Removed by Filter"].as_u64().unwrap_or(0),
                    0,
                    "{node}"
                );
                assert!(node["Actual Rows"].as_u64().unwrap() <= 3, "{node}");
                assert_ne!(node["Node Type"], "Seq Scan", "{node}");
            }
            if let Some(children) = node["Plans"].as_array() {
                for child in children {
                    inspect(child);
                }
            }
        }
        for scope in [
            crate::lane::TimelineScope::Main,
            crate::lane::TimelineScope::Lane {
                id: "requested".into(),
            },
        ] {
            for before in [false, true] {
                let statement = super::super::lanes::scoped_timeline_statement(
                    &session_timeline_page_statement(false, before, false),
                    before,
                    &scope,
                    true,
                    true,
                );
                let explain = format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {statement}");
                let mut query = sqlx::query_scalar::<_, serde_json::Value>(&explain).bind("plans");
                let index = if let crate::lane::TimelineScope::Lane { id } = &scope {
                    query = query.bind(id);
                    "idx_lane_timeline_text_page"
                } else {
                    "idx_main_timeline_text_page"
                };
                if before {
                    query = query.bind(7000_i64).bind("lane-plan-7000");
                }
                let plan = query.bind(3_i64).fetch_one(&store.pool).await.unwrap();
                assert!(plan.to_string().contains(index), "{plan}");
                inspect(&plan[0]["Plan"]);
            }
        }
        store.pool.close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;
    }
}
