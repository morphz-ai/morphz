//! Backend-independent, fenced remote persistence for the complete RuntimeStore.
//! The local SQLite instance only computes transactions. A remote failure never
//! acknowledges an operation or silently promotes that disposable replica.
pub mod compute_policy;
mod lease;
#[cfg(test)]
mod observer_tests;
pub mod protocol;
mod quiescence;
mod read_barrier;
pub mod recovery;
const FORK_MIGRATIONS: [&str; 2] = [
    "20261214_01_cognitive_snapshots",
    "20261214_02_cognitive_branches",
];

mod replica;
mod timing;
pub(crate) use timing::{observe_attempt, Record as OperationTimingRecord};
pub use timing::{TurnStoreOperation, TurnStoreProfile};

use super::terminal::{
    TerminalCommandRecord, TerminalSessionFilter, TerminalSessionRecord, TerminalStore,
    TerminalStoreError,
};
use super::*;
use crate::event::Event;
use crate::scheduler::*;
pub mod host_configuration;
pub mod host_credentials;
pub mod host_files;
pub mod host_lifecycle;
pub mod host_observers;
pub mod http;
use protocol::{Commit, Fence, Head, RemoteStoreTransport, StoreError, PROTOCOL};
use replica::Replica;
use std::{
    future::Future,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
};
use tokio::sync::Mutex;

struct ActiveReadScope {
    store_id: usize,
    pinned: Option<ReadScopeSnapshot>,
    unvalidated_reads: bool,
    inconsistent: bool,
}

#[derive(Clone)]
struct ReadScopeSnapshot {
    generation: u64,
    schema: String,
    revision: u64,
    sequence: u64,
}

impl ReadScopeSnapshot {
    fn from_replica(replica: &Replica) -> Self {
        Self {
            generation: replica.generation,
            schema: replica.schema.clone(),
            revision: replica.revision,
            sequence: replica.sequence,
        }
    }

    fn matches(&self, replica: &Replica) -> bool {
        self.generation == replica.generation
            && self.schema == replica.schema
            && self.revision == replica.revision
            && self.sequence == replica.sequence
    }
}

/// A local committed writer advanced the replica between speculative reads.
/// Only callers that can rebuild the complete projection may retry it.
#[derive(Debug)]
pub(crate) struct ReadScopeAdvanced;

impl std::fmt::Display for ReadScopeAdvanced {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("remote RuntimeStore replica changed during read scope")
    }
}

impl std::error::Error for ReadScopeAdvanced {}

tokio::task_local! {
    static ACTIVE_READ_SCOPE: Arc<std::sync::Mutex<ActiveReadScope>>;
}

pub struct RemoteRuntimeStore {
    transport: Arc<dyn RemoteStoreTransport>,
    fence: Fence,
    replica: Mutex<Option<Replica>>,
    next_replica_generation: std::sync::atomic::AtomicU64,
    reads: read_barrier::ReadBarrier,
    lost: Arc<AtomicBool>,
    lease_control: Option<Arc<dyn protocol::RemoteStoreLeaseTransport>>,
    _lease_guard: Option<lease::LeaseGuard>,
    observer_progress: OnceLock<Arc<host_observers::ObserverProgress>>,
    event_changes: tokio::sync::watch::Sender<u64>,
    browser_edge_jobs: tokio::sync::broadcast::Sender<String>,
}

/// Once a park RPC starts, only an explicit busy receipt proves this owner may
/// continue. Error, cancellation and success all fence local work immediately.
struct ParkDecision<'a> {
    lost: &'a AtomicBool,
    observers: Option<host_observers::ObserverPause>,
    busy: bool,
}

impl Drop for ParkDecision<'_> {
    fn drop(&mut self) {
        if !self.busy {
            self.lost.store(true, Ordering::Release);
            if let Some(observers) = self.observers.take() {
                observers.seal();
            }
        }
    }
}

impl RemoteRuntimeStore {
    pub async fn connect(
        transport: Arc<dyn RemoteStoreTransport>,
        fence: Fence,
    ) -> Result<Self, StoreError> {
        let store = Self {
            transport,
            fence,
            replica: Mutex::new(None),
            next_replica_generation: std::sync::atomic::AtomicU64::new(0),
            reads: read_barrier::ReadBarrier::default(),
            lost: Arc::new(AtomicBool::new(false)),
            lease_control: None,
            _lease_guard: None,
            observer_progress: OnceLock::new(),
            event_changes: tokio::sync::watch::channel(0).0,
            browser_edge_jobs: tokio::sync::broadcast::channel(128).0,
        };
        // Connecting validates schema/ownership and restores the complete state;
        // never create a local empty Runtime because the remote is unreachable.
        let replica = store.restore().await?;
        store.notify_validated_revision(replica.revision);
        *store.replica.lock().await = Some(replica);
        Ok(store)
    }

    /// Claims a fresh process identity and starts renewal before restoring the
    /// replica. The caller must run Runtime recovery and then explicitly call
    /// `complete_recovery`. Dropping the Store stops renewal, never pretends to
    /// park possibly unfinished work; lease expiry schedules durable recovery.
    pub async fn connect_owned(
        transport: Arc<dyn protocol::RemoteStoreLeaseTransport>,
    ) -> Result<Self, StoreError> {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce)
            .map_err(|error| format!("cannot generate compute owner identity: {error}"))?;
        let owner_id = format!(
            "runtime-{}",
            nonce
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
        let started = tokio::time::Instant::now();
        let claimed = transport.claim(&owner_id).await?;
        if claimed.owner_id != owner_id {
            return Err("remote Store claimed a different owner".into());
        }
        let lost = Arc::new(AtomicBool::new(false));
        let guard =
            lease::LeaseGuard::start(transport.clone(), claimed.clone(), started, lost.clone())?;
        let store = Self {
            transport: transport.clone(),
            fence: claimed.fence(),
            replica: Mutex::new(None),
            next_replica_generation: std::sync::atomic::AtomicU64::new(0),
            reads: read_barrier::ReadBarrier::default(),
            lost,
            lease_control: Some(transport),
            _lease_guard: Some(guard),
            observer_progress: OnceLock::new(),
            event_changes: tokio::sync::watch::channel(0).0,
            browser_edge_jobs: tokio::sync::broadcast::channel(128).0,
        };
        let replica = store.restore().await?;
        store.notify_validated_revision(replica.revision);
        *store.replica.lock().await = Some(replica);
        store.ensure_owned()?;
        Ok(store)
    }

    pub fn ownership_lost(&self) -> bool {
        self.lost.load(Ordering::Acquire)
    }

    pub fn compute_fence(&self) -> Fence {
        self.fence.clone()
    }

    pub fn ownership_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.lost)
    }

    /// The hosted embedding installs its observer delivery barrier once, before
    /// admitting HTTP. Ordinary/local Runtime embeddings do not select it.
    pub fn install_observer_progress(
        &self,
        progress: Arc<host_observers::ObserverProgress>,
    ) -> Result<(), StoreError> {
        if progress.fence() != &self.fence {
            return Err("observer barrier belongs to a different compute owner".into());
        }
        self.observer_progress
            .set(progress)
            .map_err(|_| "observer delivery barrier is already installed".into())
    }

    fn ensure_owned(&self) -> Result<(), StoreError> {
        if self.ownership_lost() {
            return Err(
                "remote RuntimeStore compute ownership lost; a new process must reclaim".into(),
            );
        }
        Ok(())
    }

    fn event_change_subscription(&self) -> Result<tokio::sync::watch::Receiver<u64>, StoreError> {
        self.ensure_owned()?;
        Ok(self.event_changes.subscribe())
    }

    // All ingress writes belong to this fenced compute owner. The disposable
    // replica's speculative notifications are never exposed. A newer revision
    // is announced only after a remote commit receipt or validated read;
    // unchanged reads neither wake observers nor initiate background I/O.
    fn notify_validated_revision(&self, revision: u64) {
        self.event_changes.send_if_modified(|previous| {
            if revision <= *previous {
                return false;
            }
            *previous = revision;
            true
        });
    }

    pub async fn complete_recovery(&self) -> Result<(), StoreError> {
        self.ensure_owned()?;
        self.lease_control
            .as_ref()
            .ok_or("this Store uses an externally managed compute fence")?
            .complete_recovery(&self.fence)
            .await
    }

    /// Caller holds a closed HTTP admission gate. Taking the replica mutex
    /// prevents native workers from claiming any new physical operation during
    /// the final snapshot and park RPC. No business state is cancelled/rewritten.
    pub async fn try_park(&self, process_idle: impl Fn() -> bool) -> Result<bool, StoreError> {
        let mut slot = self.replica.lock().await;
        self.ensure_owned()?;
        if !process_idle() {
            return Ok(false);
        }
        self.reads.wait().await;
        self.ensure_owned()?;
        if self.reads.invalidated() {
            *slot = None;
        }
        self.reads.reset()?;
        let mut replica = match slot.take() {
            Some(replica) => replica,
            None => self.restore().await?,
        };
        let head = self.transport.head(&self.fence).await?;
        self.validate_head(&head, &replica.schema)?;
        if head.revision != replica.revision || head.sequence != replica.sequence {
            replica = self.restore().await?;
        }
        let snapshot = quiescence::inspect(&replica.store).await?;
        if !snapshot.blockers.is_empty() || !process_idle() {
            tracing::debug!(event_code = "host.park.deferred", blockers = ?snapshot.blockers, "Native owners are not quiescent");
            *slot = Some(replica);
            return Ok(false);
        }
        let observer_pause = if let Some(progress) = self.observer_progress.get() {
            let Some(pause) = progress.pause() else {
                *slot = Some(replica);
                return Ok(false);
            };
            if !pause.caught_up(&replica.store).await? || !process_idle() {
                *slot = Some(replica);
                return Ok(false);
            }
            Some(pause)
        } else {
            None
        };
        // Keep both the replica lock and the observer pause until the durable
        // park decision. No new fact or publication may cross this boundary.
        let lease_control = self
            .lease_control
            .as_ref()
            .ok_or("parking requires owned compute")?;
        let mut decision = ParkDecision {
            lost: &self.lost,
            observers: observer_pause,
            busy: false,
        };
        let parked = lease_control
            .park(
                &self.fence,
                replica.revision,
                snapshot.next_wake.map(|time| time.timestamp_millis()),
            )
            .await?
            .parked;
        if !parked {
            decision.busy = true;
            *slot = Some(replica);
        }
        drop(decision);
        Ok(parked)
    }

    fn validate_head_counters_and_protocol(&self, head: &Head) -> Result<(), StoreError> {
        const MAX_SAFE_COUNTER: u64 = (1 << 53) - 1;
        if head.revision > MAX_SAFE_COUNTER
            || head.sequence > MAX_SAFE_COUNTER
            || self.fence.epoch > MAX_SAFE_COUNTER
            || (head.schema.is_none() && (head.revision != 0 || head.sequence != 0))
        {
            return Err("invalid remote RuntimeStore head".into());
        }
        if head.protocol != PROTOCOL {
            return Err("unsupported remote RuntimeStore protocol".into());
        }
        Ok(())
    }

    fn validate_head(&self, head: &Head, schema: &str) -> Result<(), StoreError> {
        self.validate_head_counters_and_protocol(head)?;
        if head.schema.as_ref().is_some_and(|remote| remote != schema) {
            return Err("remote RuntimeStore schema mismatch; explicit migration required".into());
        }
        Ok(())
    }

    async fn restore(&self) -> Result<Replica, StoreError> {
        let mut replica = Replica::create().await?;
        let head = self.transport.head(&self.fence).await?;
        self.validate_head_counters_and_protocol(&head)?;
        if head.schema.is_none() {
            let commit = Commit {
                protocol: PROTOCOL.into(),
                schema: replica.schema.clone(),
                expected_schema: None,
                base_revision: head.revision,
                sequence: head.sequence + 1,
                changes: replica.seed().await?,
            };
            let head = self.transport.commit(&self.fence, &commit).await?;
            self.validate_head(&head, &replica.schema)?;
            replica.revision = head.revision;
            replica.sequence = head.sequence;
            replica.install_journal().await?;
        } else if head.schema.as_deref() == Some(replica.schema.as_str()) {
            replica.clear_seed().await?;
            let mut after = None;
            loop {
                let page = self
                    .transport
                    .page(&self.fence, head.revision, after.as_deref())
                    .await?;
                if page.head != head {
                    return Err("remote RuntimeStore snapshot changed during restore".into());
                }
                replica.import(&page.records).await?;
                if page.next.is_none() {
                    break;
                }
                if page.records.is_empty() || page.next == after {
                    return Err("remote RuntimeStore snapshot did not advance".into());
                }
                after = page.next;
            }
            replica.finish_import().await?;
            // Validate the fence and revision again even when the final page was
            // empty. A reclaimed owner must not start recovery on stale state.
            if self.transport.head(&self.fence).await? != head {
                return Err("remote RuntimeStore ownership or revision changed".into());
            }
            replica.revision = head.revision;
            replica.sequence = head.sequence;
            replica.install_journal().await?;
        } else {
            let remote_schema = head
                .schema
                .clone()
                .ok_or("invalid remote RuntimeStore head")?;
            if remote_schema.len() != 64
                || !remote_schema
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            {
                return Err(
                    "remote RuntimeStore schema mismatch; explicit migration required".into(),
                );
            }
            const MIGRATION_BATCH_MAX_ROWS: i64 = 5_000;
            const MIGRATION_BATCH_MAX_BYTES: usize = 4 * 1024 * 1024;
            const MIGRATION_TOMBSTONE_MAX_KEYS: usize = 2_048;
            const MIGRATION_TOMBSTONE_MAX_BYTES: usize = 256 * 1024;
            replica.clear_seed().await?;
            let mut tombstone_plan = replica::LegacyTombstonePlan::default();
            let mut batch2_state = replica::Batch2LegacyImportState::default();
            let mut after = None;
            loop {
                let page = self
                    .transport
                    .page(&self.fence, head.revision, after.as_deref())
                    .await?;
                if page.head != head {
                    return Err("remote RuntimeStore snapshot changed during restore".into());
                }
                replica
                    .import_legacy_records(&page.records, &mut tombstone_plan, &mut batch2_state)
                    .await?;
                if page.next.is_none() {
                    break;
                }
                if page.records.is_empty() || page.next == after {
                    return Err("remote RuntimeStore snapshot did not advance".into());
                }
                after = page.next;
            }
            let has_lanes = replica
                .has_migration(crate::memory::lanes::SESSION_LANE_PAYLOAD_MIGRATION)
                .await?;
            let has_custom = replica
                .has_migration(crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION)
                .await?;
            let has_batch2 = replica
                .has_migration(crate::memory::sqlite::BATCH2_CONTEXTDB_MIGRATION)
                .await?;
            let fork_upgrade = remote_schema == replica.before_fork_schema
                && !replica.has_migration(FORK_MIGRATIONS[0]).await?
                && !replica.has_migration(FORK_MIGRATIONS[1]).await?;
            if has_lanes && has_custom && has_batch2 && !fork_upgrade {
                return Err(
                    "remote RuntimeStore schema mismatch; explicit migration required".into(),
                );
            }
            replica
                .finalize_batch2_legacy_import(has_batch2, &batch2_state)
                .await?;
            replica.finish_import().await?;
            if self.transport.head(&self.fence).await? != head {
                return Err("remote RuntimeStore ownership or revision changed".into());
            }
            replica.install_journal().await?;
            for version in FORK_MIGRATIONS {
                if !replica.has_migration(version).await? {
                    replica.record_migration(version).await?;
                }
            }
            if !has_lanes {
                crate::memory::lanes::migrate_session_lane_payloads_sqlite(replica.pool()).await?;
            }
            if !has_custom {
                replica
                    .record_migration(crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION)
                    .await?;
            }
            if !has_batch2 {
                replica
                    .record_migration(crate::memory::sqlite::BATCH2_CONTEXTDB_MIGRATION)
                    .await?;
            }

            // Stream migration deltas in bounded batches (<= 4 MiB / <= 5,000 rows each)
            // under the existing schema so any crash before the final atomic schema flip
            // resumes cleanly and idempotently, never exceeding MAX_COMMIT_BYTES (8 MiB).
            let mut current_revision = head.revision;
            let mut current_sequence = head.sequence;
            let commit_batch = |schema: String,
                                expected_schema: Option<String>,
                                base_revision: u64,
                                sequence: u64,
                                changes: Vec<protocol::Change>|
             -> Result<Commit, StoreError> {
                let commit = Commit {
                    protocol: PROTOCOL.into(),
                    schema,
                    expected_schema,
                    base_revision,
                    sequence,
                    changes,
                };
                if serde_json::to_vec(&commit)?.len() > protocol::MAX_COMMIT_BYTES
                    || commit.changes.iter().any(|change| {
                        serde_json::to_vec(change)
                            .map_or(true, |bytes| bytes.len() > protocol::MAX_RECORD_BYTES)
                    })
                {
                    return Err("remote RuntimeStore migration exceeds backend capacity".into());
                }
                Ok(commit)
            };

            // Phase A1: Upsert migrated tables in bounded batches.
            let mut migrated_tables: Vec<&'static str> = Vec::new();
            if !has_lanes {
                migrated_tables.extend(["session_lanes", "session_lane_roots"]);
            }
            if !has_custom {
                migrated_tables.extend([
                    "agent_custom_heads",
                    "agent_custom_versions",
                    "agent_custom_command_receipts",
                    "thread_custom_mounts",
                    "thread_custom_bindings",
                ]);
            }
            if !has_batch2 {
                migrated_tables.extend([
                    "contextdb_contexts",
                    "contextdb_runtime_heads",
                    "contextdb_nodes",
                    "contextdb_receipts",
                ]);
            }
            for table_name in migrated_tables {
                let mut after_rowid: Option<i64> = None;
                loop {
                    let (batch, next_rowid) = replica
                        .export_table_batch(
                            table_name,
                            after_rowid,
                            MIGRATION_BATCH_MAX_ROWS,
                            MIGRATION_BATCH_MAX_BYTES,
                        )
                        .await?;
                    if batch.is_empty() {
                        break;
                    }
                    let commit = commit_batch(
                        remote_schema.clone(),
                        None,
                        current_revision,
                        current_sequence + 1,
                        batch,
                    )?;
                    let receipt = self.transport.commit(&self.fence, &commit).await?;
                    self.validate_head(&receipt, &remote_schema)?;
                    current_revision = receipt.revision;
                    current_sequence = receipt.sequence;
                    match next_rowid {
                        Some(rowid) => after_rowid = Some(rowid),
                        None => break,
                    }
                }
            }

            // Phase A2: Upsert payload-rewritten events & session_message_requests in bounded batches.
            {
                let mut delta_cursor: Option<(String, String)> = None;
                loop {
                    let (batch, next_cursor) = replica
                        .export_delta_batch(
                            delta_cursor.as_ref(),
                            false,
                            MIGRATION_BATCH_MAX_ROWS,
                            MIGRATION_BATCH_MAX_BYTES,
                        )
                        .await?;
                    if batch.is_empty() {
                        break;
                    }
                    let commit = commit_batch(
                        remote_schema.clone(),
                        None,
                        current_revision,
                        current_sequence + 1,
                        batch,
                    )?;
                    let receipt = self.transport.commit(&self.fence, &commit).await?;
                    self.validate_head(&receipt, &remote_schema)?;
                    current_revision = receipt.revision;
                    current_sequence = receipt.sequence;
                    delta_cursor = next_cursor;
                }
            }

            // Phase A3: Tombstone legacy tables (`session_discussions*`, `agent_rom_*`, `thread_rom_*`).
            // Buffered keys (`<= 256 KiB` = `16,384` compact entries captured during initial restore)
            // commit directly without extra `page()` calls; any table that overflowed the fixed buffer
            // seeks directly to `[legacy_table, last_buffered_key]` and stops at table end without
            // scanning unrelated snapshot tables.
            if !tombstone_plan.buffered_keys.is_empty()
                || !tombstone_plan.overflow_resume_key_by_table.is_empty()
            {
                let mut tombstone_batch: Vec<protocol::Change> =
                    Vec::with_capacity(MIGRATION_TOMBSTONE_MAX_KEYS.min(512));
                let mut tombstone_bytes: usize = 0;

                for (legacy_table, rowid) in std::mem::take(&mut tombstone_plan.buffered_keys) {
                    let tombstone = protocol::Change {
                        table: legacy_table.as_str().to_string(),
                        key: rowid.to_string(),
                        values: None,
                    };
                    let change_bytes = serde_json::to_vec(&tombstone)?.len() + 2;
                    if !tombstone_batch.is_empty()
                        && (tombstone_batch.len() >= MIGRATION_TOMBSTONE_MAX_KEYS
                            || tombstone_bytes.saturating_add(change_bytes)
                                > MIGRATION_TOMBSTONE_MAX_BYTES)
                    {
                        let commit = commit_batch(
                            remote_schema.clone(),
                            None,
                            current_revision,
                            current_sequence + 1,
                            std::mem::take(&mut tombstone_batch),
                        )?;
                        tombstone_bytes = 0;
                        let receipt = self.transport.commit(&self.fence, &commit).await?;
                        self.validate_head(&receipt, &remote_schema)?;
                        current_revision = receipt.revision;
                        current_sequence = receipt.sequence;
                    }
                    tombstone_bytes = tombstone_bytes.saturating_add(change_bytes);
                    tombstone_batch.push(tombstone);
                }
                if !tombstone_batch.is_empty() {
                    let commit = commit_batch(
                        remote_schema.clone(),
                        None,
                        current_revision,
                        current_sequence + 1,
                        std::mem::take(&mut tombstone_batch),
                    )?;
                    tombstone_bytes = 0;
                    let receipt = self.transport.commit(&self.fence, &commit).await?;
                    self.validate_head(&receipt, &remote_schema)?;
                    current_revision = receipt.revision;
                    current_sequence = receipt.sequence;
                }

                for (legacy_table, maybe_last_key) in tombstone_plan.overflow_resume_key_by_table {
                    let table_name = legacy_table.as_str();
                    let mut resume_after_key = maybe_last_key;
                    loop {
                        let key_page = self
                            .transport
                            .table_keys(
                                &self.fence,
                                current_revision,
                                table_name,
                                resume_after_key.as_deref(),
                            )
                            .await?;
                        self.validate_head(&key_page.head, &remote_schema)?;
                        if key_page.head.revision != current_revision
                            || key_page.head.sequence != current_sequence
                        {
                            return Err(
                                "remote RuntimeStore snapshot changed during migration".into()
                            );
                        }
                        let mut stopped_mid_page = false;
                        for row_key in &key_page.keys {
                            let tombstone = protocol::Change {
                                table: table_name.to_string(),
                                key: row_key.clone(),
                                values: None,
                            };
                            let change_bytes = serde_json::to_vec(&tombstone)?.len() + 2;
                            if !tombstone_batch.is_empty()
                                && (tombstone_batch.len() >= MIGRATION_TOMBSTONE_MAX_KEYS
                                    || tombstone_bytes.saturating_add(change_bytes)
                                        > MIGRATION_TOMBSTONE_MAX_BYTES)
                            {
                                stopped_mid_page = true;
                                break;
                            }
                            tombstone_bytes = tombstone_bytes.saturating_add(change_bytes);
                            tombstone_batch.push(tombstone);
                        }
                        if stopped_mid_page {
                            let commit = commit_batch(
                                remote_schema.clone(),
                                None,
                                current_revision,
                                current_sequence + 1,
                                std::mem::take(&mut tombstone_batch),
                            )?;
                            tombstone_bytes = 0;
                            let receipt = self.transport.commit(&self.fence, &commit).await?;
                            self.validate_head(&receipt, &remote_schema)?;
                            current_revision = receipt.revision;
                            current_sequence = receipt.sequence;
                            continue;
                        }
                        if key_page.next.is_none() {
                            break;
                        }
                        if key_page.keys.is_empty() || key_page.next == resume_after_key {
                            return Err("remote RuntimeStore key page did not advance".into());
                        }
                        resume_after_key = key_page.next;
                    }
                    if !tombstone_batch.is_empty() {
                        let commit = commit_batch(
                            remote_schema.clone(),
                            None,
                            current_revision,
                            current_sequence + 1,
                            std::mem::take(&mut tombstone_batch),
                        )?;
                        tombstone_bytes = 0;
                        let receipt = self.transport.commit(&self.fence, &commit).await?;
                        self.validate_head(&receipt, &remote_schema)?;
                        current_revision = receipt.revision;
                        current_sequence = receipt.sequence;
                    }
                }
            }

            // Phase B: Final atomic schema-switch commit after all data batches are durably committed.
            let (migration_markers, _) = replica
                .export_delta_batch(
                    None,
                    true,
                    MIGRATION_BATCH_MAX_ROWS,
                    MIGRATION_BATCH_MAX_BYTES,
                )
                .await?;
            let commit = commit_batch(
                replica.schema.clone(),
                Some(remote_schema),
                current_revision,
                current_sequence + 1,
                migration_markers,
            )?;
            let migrated_head = self.transport.commit(&self.fence, &commit).await?;
            self.validate_head(&migrated_head, &replica.schema)?;
            replica.clear_journal().await?;
            replica.revision = migrated_head.revision;
            replica.sequence = migrated_head.sequence;
        }
        replica.generation = self.next_replica_generation.fetch_add(1, Ordering::Relaxed) + 1;
        tracing::info!(
            event_code = "memory.remote.replica_ready",
            disk_backed = true,
            replica_dir = %replica
                .storage_path()
                .parent()
                .map(|parent| parent.display().to_string())
                .unwrap_or_default(),
            revision = replica.revision,
            "Disposable disk-backed remote store replica ready"
        );
        Ok(replica)
    }

    /// Batch multiple read-only Store calls into a single live-fenced `head()`
    /// validation performed after all local reads complete and before any
    /// value escapes. Never holds `ReadBarrier` across inner awaits (no writer
    /// deadlock). Only a successful commit in this scope, based on the exact
    /// pinned snapshot, can validate preceding reads and advance the scope.
    pub async fn with_read_scope<T, F>(&self, fut: F) -> Result<T, StoreError>
    where
        F: Future<Output = T>,
    {
        let store_id = self as *const Self as usize;
        let already_in_scope = ACTIVE_READ_SCOPE
            .try_with(|scope| scope.lock().unwrap_or_else(|e| e.into_inner()).store_id == store_id)
            .unwrap_or(false);
        if already_in_scope {
            return Ok(fut.await);
        }
        let scope = Arc::new(std::sync::Mutex::new(ActiveReadScope {
            store_id,
            pinned: None,
            unvalidated_reads: false,
            inconsistent: false,
        }));
        let output = ACTIVE_READ_SCOPE.scope(Arc::clone(&scope), fut).await;
        self.validate_read_scope(&scope).await?;
        Ok(output)
    }

    async fn validate_read_scope(
        &self,
        scope: &Arc<std::sync::Mutex<ActiveReadScope>>,
    ) -> Result<(), StoreError> {
        let (unvalidated_reads, pinned, inconsistent) = {
            let s = scope.lock().unwrap_or_else(|e| e.into_inner());
            (s.unvalidated_reads, s.pinned.clone(), s.inconsistent)
        };
        if inconsistent {
            return Err(ReadScopeAdvanced.into());
        }
        if !unvalidated_reads {
            return Ok(());
        }
        let Some(pinned) = pinned else {
            return Err("remote RuntimeStore read scope missing snapshot".into());
        };
        let slot = self.replica.lock().await;
        if self.reads.at_capacity() {
            self.reads.wait().await;
        }
        self.ensure_owned()?;
        if self.reads.invalidated() {
            return Err("remote RuntimeStore read snapshot was invalidated".into());
        }
        let Some(replica) = slot.as_ref() else {
            return Err("remote RuntimeStore replica unavailable during read scope".into());
        };
        if !pinned.matches(replica) {
            return Err(ReadScopeAdvanced.into());
        }
        let mut validation = self.reads.begin(&self.replica)?;
        drop(slot);
        let head = self.transport.head(&self.fence).await?;
        self.validate_head(&head, &pinned.schema)?;
        if head.revision != pinned.revision || head.sequence != pinned.sequence {
            return Err("remote RuntimeStore changed during read".into());
        }
        validation.validated();
        self.notify_validated_revision(pinned.revision);
        Ok(())
    }

    async fn execute<T, F, Fut>(&self, name: &'static str, operation: F) -> Result<T, StoreError>
    where
        T: Send,
        F: FnOnce(Arc<sqlite::SqliteStore>) -> Fut + Send,
        Fut: Future<Output = T> + Send,
    {
        let mut timing = timing::OperationTiming::start(name);
        let store_id = self as *const Self as usize;
        let active_scope = ACTIVE_READ_SCOPE
            .try_with(Arc::clone)
            .ok()
            .filter(|s| s.lock().unwrap_or_else(|e| e.into_inner()).store_id == store_id);
        let mut slot = self.replica.lock().await;
        if self.reads.at_capacity() {
            self.reads.wait().await;
        }
        timing.mark(timing::Stage::Restore);
        self.ensure_owned()?;
        if let Some(scope) = &active_scope {
            let mut s = scope.lock().unwrap_or_else(|e| e.into_inner());
            if s.inconsistent {
                return Err(ReadScopeAdvanced.into());
            }
            if let Some(pinned) = &s.pinned {
                if self.reads.invalidated() || slot.is_none() {
                    return Err("remote RuntimeStore read snapshot was invalidated".into());
                }
                if !slot.as_ref().is_some_and(|replica| pinned.matches(replica)) {
                    // Reject before running the operation. Replacing a stale pin
                    // with the current replica would also let a scoped mutation
                    // commit using decisions made from older, speculative reads.
                    s.inconsistent = true;
                    return Err(ReadScopeAdvanced.into());
                }
            }
        }
        if slot.is_none() || self.reads.invalidated() {
            self.reads.wait().await;
            self.ensure_owned()?;
            *slot = None;
            self.reads.reset()?;
        }
        // Taking ownership is a cancellation guard: any dropped future leaves
        // None. A speculative or ambiguously committed cache is never reused.
        let mut replica = match slot.take() {
            Some(replica) => replica,
            None => self.restore().await?,
        };
        // Compute speculatively against the last acknowledged replica. Nothing
        // escapes this method until the live-fenced head (read) or atomic CAS
        // receipt (write) validates it below. A pre-read cannot protect that
        // interval and only adds a serialized network roundtrip. Any conflict
        // or lost receipt leaves the slot empty, so the next call restores.
        timing.mark(timing::Stage::Local);
        let result = operation(replica.store.clone()).await;
        self.ensure_owned()?;
        timing.mark(timing::Stage::Journal);
        let changes = replica.changes().await?;
        if changes.is_empty() {
            if let Some(scope) = &active_scope {
                {
                    let mut s = scope.lock().unwrap_or_else(|e| e.into_inner());
                    s.pinned
                        .get_or_insert_with(|| ReadScopeSnapshot::from_replica(&replica));
                    s.unvalidated_reads = true;
                }
                *slot = Some(replica);
                drop(slot);
                timing.read();
                timing.validated();
                return Ok(result);
            }
            // Reads must not create durable writes merely to prove ownership.
            // The live-fenced head validates the exact snapshot used above.
            // Local computation stays serialized. Only journal-empty results
            // release the slot while their independent head RPCs are pending.
            // A write, restore or park must drain them before proceeding.
            timing.read();
            let mut validation = self.reads.begin(&self.replica)?;
            let (schema, revision, sequence) =
                (replica.schema.clone(), replica.revision, replica.sequence);
            *slot = Some(replica);
            drop(slot);
            timing.mark(timing::Stage::Authority);
            let head = self.transport.head(&self.fence).await?;
            self.validate_head(&head, &schema)?;
            if head.revision != revision || head.sequence != sequence {
                return Err("remote RuntimeStore changed during read".into());
            }
            validation.validated();
            timing.validated();
            self.notify_validated_revision(revision);
            return Ok(result);
        }
        let commit = Commit {
            protocol: PROTOCOL.into(),
            schema: replica.schema.clone(),
            expected_schema: None,
            base_revision: replica.revision,
            sequence: replica.sequence + 1,
            changes,
        };
        if serde_json::to_vec(&commit)?.len() > protocol::MAX_COMMIT_BYTES
            || commit.changes.iter().any(|change| {
                serde_json::to_vec(change)
                    .map_or(true, |bytes| bytes.len() > protocol::MAX_RECORD_BYTES)
            })
        {
            return Err("remote RuntimeStore atomic operation exceeds backend capacity".into());
        }
        // Native operations returning Err may have deliberately persisted bookkeeping;
        // their delta must be committed before returning that original result.
        timing.commit();
        timing.mark(timing::Stage::Queue);
        self.reads.wait().await;
        self.ensure_owned()?;
        if self.reads.invalidated() {
            return Err("remote RuntimeStore write snapshot was invalidated by a read".into());
        }
        timing.mark(timing::Stage::Authority);
        let head = self.transport.commit(&self.fence, &commit).await?;
        self.validate_head(&head, &replica.schema)?;
        if head.revision != replica.revision + 1 || head.sequence != commit.sequence {
            return Err("invalid remote RuntimeStore commit receipt".into());
        }
        timing.mark(timing::Stage::Finalize);
        replica.clear_journal().await?;
        replica.revision = head.revision;
        replica.sequence = head.sequence;
        if let Some(scope) = &active_scope {
            let mut s = scope.lock().unwrap_or_else(|e| e.into_inner());
            s.pinned = Some(ReadScopeSnapshot::from_replica(&replica));
            s.unvalidated_reads = false;
        }
        *slot = Some(replica);
        timing.validated();
        self.notify_validated_revision(head.revision);
        Ok(result)
    }
}

include!(concat!(env!("OUT_DIR"), "/remote_store_impls.rs"));

#[cfg(test)]
mod generated_terminal_contract_tests {
    use super::*;

    #[test]
    fn terminal_store_is_part_of_the_complete_remote_trait_graph() {
        fn assert_store<T: RuntimeStore + TerminalStore>() {}
        assert_store::<RemoteRuntimeStore>();
        let actual = REMOTE_STORE_OPERATION_NAMES
            .iter()
            .copied()
            .filter(|name| name.starts_with("TerminalStore::"))
            .collect::<std::collections::BTreeSet<_>>();
        let expected = [
            "TerminalStore::terminal_count",
            "TerminalStore::terminal_command",
            "TerminalStore::reserve_terminal_command",
            "TerminalStore::finish_terminal_command",
            "TerminalStore::create_terminal",
            "TerminalStore::terminal",
            "TerminalStore::terminals",
            "TerminalStore::compare_terminal",
            "TerminalStore::terminal_checkpoint",
            "TerminalStore::save_terminal_checkpoint",
        ]
        .into_iter()
        .collect();
        assert_eq!(actual, expected);
    }
}
