//! Deterministic, socket-free integration of the real RemoteRuntimeStore, its
//! SQLite replica/journal and park lifecycle. The fake authority only implements
//! fenced storage/receipts; it cannot skip any native quiescence or queue check.
use super::{host_observers::*, protocol::*, *};
use std::{
    collections::BTreeMap,
    future::{poll_fn, Future},
    sync::atomic::{AtomicU8, AtomicUsize},
    task::Poll,
    time::Duration,
};
use tokio::sync::Notify;

struct AuthorityState {
    owner: Option<Fence>,
    epoch: u64,
    recovered: bool,
    head: Head,
    records: BTreeMap<(String, String), Change>,
}
struct Authority {
    state: Mutex<AuthorityState>,
    park_mode: AtomicU8,
    park_calls: AtomicUsize,
    park_entered: Notify,
    park_release: Notify,
    head_calls: AtomicUsize,
    head_mode: AtomicU8,
    head_entered: Notify,
    head_release: Notify,
    commit_calls: AtomicUsize,
    commit_mode: AtomicU8,
    commit_entered: Notify,
    commit_release: Notify,
    page_calls: AtomicUsize,
    key_page_calls: AtomicUsize,
    events_rows_paged: AtomicUsize,
    max_tombstones_in_commit: AtomicUsize,
}
impl Authority {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(AuthorityState {
                owner: None,
                epoch: 0,
                recovered: false,
                head: Head {
                    protocol: PROTOCOL.into(),
                    schema: None,
                    revision: 0,
                    sequence: 0,
                },
                records: BTreeMap::new(),
            }),
            park_mode: AtomicU8::new(0),
            park_calls: AtomicUsize::new(0),
            park_entered: Notify::new(),
            park_release: Notify::new(),
            head_calls: AtomicUsize::new(0),
            head_mode: AtomicU8::new(0),
            head_entered: Notify::new(),
            head_release: Notify::new(),
            commit_calls: AtomicUsize::new(0),
            commit_mode: AtomicU8::new(0),
            commit_entered: Notify::new(),
            commit_release: Notify::new(),
            page_calls: AtomicUsize::new(0),
            key_page_calls: AtomicUsize::new(0),
            events_rows_paged: AtomicUsize::new(0),
            max_tombstones_in_commit: AtomicUsize::new(0),
        })
    }
    async fn owned(
        &self,
        fence: &Fence,
    ) -> Result<tokio::sync::MutexGuard<'_, AuthorityState>, StoreError> {
        let state = self.state.lock().await;
        if state.owner.as_ref() != Some(fence) {
            return Err("test authority: fenced".into());
        }
        Ok(state)
    }
}
#[async_trait::async_trait]
impl RemoteStoreTransport for Authority {
    async fn head(&self, fence: &Fence) -> Result<Head, StoreError> {
        self.head_calls.fetch_add(1, Ordering::SeqCst);
        let mode = self.head_mode.swap(0, Ordering::SeqCst);
        if mode == 1 || mode == 3 {
            self.head_entered.notify_one();
            self.head_release.notified().await;
        }
        if mode == 3 {
            return Err("test authority: read receipt lost".into());
        }
        let head = self.owned(fence).await?.head.clone();
        if mode == 2 {
            self.head_entered.notify_one();
            self.head_release.notified().await;
        }
        Ok(head)
    }
    async fn page(
        &self,
        fence: &Fence,
        revision: u64,
        after: Option<&str>,
    ) -> Result<Page, StoreError> {
        const PAGE_MAX_RECORDS: usize = 500;
        const PAGE_MAX_BYTES: usize = 2 * 1024 * 1024;
        self.page_calls.fetch_add(1, Ordering::SeqCst);
        let state = self.owned(fence).await?;
        if state.head.revision != revision {
            return Err("test authority: store_revision_conflict".into());
        }
        let iter: Box<dyn Iterator<Item = (&(String, String), &Change)> + '_> = match after {
            None => Box::new(state.records.iter()),
            Some(cursor_raw) => {
                let cursor: (String, String) = serde_json::from_str(cursor_raw)
                    .map_err(|_| -> StoreError { "test authority: invalid_store_cursor".into() })?;
                Box::new(state.records.range((
                    std::ops::Bound::Excluded(cursor),
                    std::ops::Bound::Unbounded,
                )))
            }
        };
        let mut records = Vec::new();
        let mut bytes: usize = 0;
        let mut next = None;
        for (_, record) in iter {
            let row_bytes = serde_json::to_vec(&record.values)?.len();
            if records.len() >= PAGE_MAX_RECORDS
                || (!records.is_empty() && bytes.saturating_add(row_bytes) > PAGE_MAX_BYTES)
            {
                let last: &Change = records.last().expect("non-empty page");
                next = Some(serde_json::to_string(&(&last.table, &last.key))?);
                break;
            }
            bytes = bytes.saturating_add(row_bytes);
            if record.table == "events" {
                self.events_rows_paged.fetch_add(1, Ordering::SeqCst);
            }
            records.push(record.clone());
        }
        Ok(Page {
            head: state.head.clone(),
            records,
            next,
        })
    }
    async fn table_keys(
        &self,
        fence: &Fence,
        revision: u64,
        table: &str,
        after_key: Option<&str>,
    ) -> Result<KeyPage, StoreError> {
        const KEY_PAGE_MAX_KEYS: usize = 2_048;
        self.key_page_calls.fetch_add(1, Ordering::SeqCst);
        let state = self.owned(fence).await?;
        if state.head.revision != revision {
            return Err("test authority: store_revision_conflict".into());
        }
        let start = (table.to_string(), after_key.unwrap_or("").to_string());
        let mut keys = Vec::new();
        let mut next = None;
        for ((row_table, row_key), _) in state
            .records
            .range((std::ops::Bound::Excluded(start), std::ops::Bound::Unbounded))
        {
            if row_table != table {
                break;
            }
            if keys.len() >= KEY_PAGE_MAX_KEYS {
                next = keys.last().cloned();
                break;
            }
            keys.push(row_key.clone());
        }
        Ok(KeyPage {
            head: state.head.clone(),
            keys,
            next,
        })
    }
    async fn commit(&self, fence: &Fence, request: &Commit) -> Result<Head, StoreError> {
        self.commit_calls.fetch_add(1, Ordering::SeqCst);
        let mode = self.commit_mode.swap(0, Ordering::SeqCst);
        if mode == 1 {
            self.commit_entered.notify_one();
            self.commit_release.notified().await;
        }
        let mut state = self.owned(fence).await?;
        if serde_json::to_vec(request)?.len() > protocol::MAX_COMMIT_BYTES {
            return Err("test authority: store_commit_capacity_exceeded".into());
        }
        if let Some(expected) = request.expected_schema.as_deref() {
            if state.head.schema.as_deref() != Some(expected) {
                return Err("test authority: store_schema_mismatch".into());
            }
        } else if state
            .head
            .schema
            .as_deref()
            .is_some_and(|current| current != request.schema)
        {
            return Err("test authority: store_schema_mismatch".into());
        }
        if state.head.revision != request.base_revision
            || state.head.sequence + 1 != request.sequence
        {
            return Err("test authority: snapshot conflict".into());
        }
        let tombstone_count = request
            .changes
            .iter()
            .filter(|change| change.values.is_none())
            .count();
        self.max_tombstones_in_commit
            .fetch_max(tombstone_count, Ordering::SeqCst);
        for change in &request.changes {
            let key = (change.table.clone(), change.key.clone());
            if change.values.is_some() {
                state.records.insert(key, change.clone());
            } else {
                state.records.remove(&key);
            }
        }
        state.head.schema = Some(request.schema.clone());
        state.head.revision += 1;
        state.head.sequence = request.sequence;
        let head = state.head.clone();
        drop(state);
        if mode == 2 {
            self.commit_entered.notify_one();
            self.commit_release.notified().await;
        }
        if mode == 3 {
            return Err("test authority: commit receipt lost".into());
        }
        Ok(head)
    }
}
#[async_trait::async_trait]
impl RemoteStoreLeaseTransport for Authority {
    async fn claim(&self, owner_id: &str) -> Result<Lease, StoreError> {
        let mut state = self.state.lock().await;
        assert!(state.owner.is_none());
        state.epoch += 1;
        let lease = Lease {
            owner_id: owner_id.into(),
            epoch: state.epoch,
            ttl_ms: 30_000,
        };
        state.owner = Some(lease.fence());
        state.recovered = false;
        Ok(lease)
    }
    async fn renew(&self, fence: &Fence) -> Result<Lease, StoreError> {
        let _state = self.owned(fence).await?;
        Ok(Lease {
            owner_id: fence.owner_id.clone(),
            epoch: fence.epoch,
            ttl_ms: 30_000,
        })
    }
    async fn complete_recovery(&self, fence: &Fence) -> Result<(), StoreError> {
        self.owned(fence).await?.recovered = true;
        Ok(())
    }
    async fn park(
        &self,
        fence: &Fence,
        revision: u64,
        _wake: Option<i64>,
    ) -> Result<ParkReceipt, StoreError> {
        self.park_calls.fetch_add(1, Ordering::SeqCst);
        let mode = self.park_mode.load(Ordering::SeqCst);
        if mode == 3 {
            self.park_entered.notify_one();
            self.park_release.notified().await;
        }
        let mut state = self.owned(fence).await?;
        assert!(state.recovered);
        assert_eq!(state.head.revision, revision);
        if mode == 1 {
            return Ok(ParkReceipt { parked: false });
        }
        if mode == 2 {
            return Err("test authority: transport failed before park commit".into());
        }
        state.owner = None;
        drop(state);
        if mode == 4 {
            self.park_entered.notify_one();
            self.park_release.notified().await;
        }
        if mode == 5 {
            return Err("test authority: park committed but receipt lost".into());
        }
        Ok(ParkReceipt { parked: true })
    }
}

fn event(id: &str) -> Event {
    Event::new(
        id.into(),
        "test".into(),
        "test".into(),
        "test/observer".into(),
        serde_json::json!({"text":"synthetic"})
            .as_object()
            .unwrap()
            .clone(),
    )
}
fn draft() -> Event {
    let mut event = event("draft");
    event.event_type = "runtime_ephemeral".into();
    event
        .payload
        .insert("session_id".into(), "synthetic-session".into());
    event
}
fn ack(queue: &mut ObserverQueue, epoch: u64) {
    let publication = queue.begin_publication().unwrap();
    let sequence = publication.batch().sequence;
    publication
        .acknowledge(ObserverReceipt { epoch, sequence })
        .unwrap();
}
async fn setup() -> (Arc<Authority>, Arc<RemoteRuntimeStore>, ObserverQueue) {
    let authority = Authority::new();
    let store = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );
    store.complete_recovery().await.unwrap();
    let queue = ObserverQueue::new(store.compute_fence(), 0).unwrap();
    store.install_observer_progress(queue.progress()).unwrap();
    (authority, store, queue)
}
async fn catch_up(store: &RemoteRuntimeStore, queue: &mut ObserverQueue) {
    let events = store
        .query(QueryFilter {
            after_sequence: Some(queue.through()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(queue.try_stage(&events, &[], false).unwrap());
    while queue.is_pending() {
        ack(queue, store.compute_fence().epoch);
    }
}

#[tokio::test]
async fn native_park_requires_reset_ack_and_the_current_append_frontier() {
    let (authority, store, mut queue) = setup().await;
    let epoch = store.compute_fence().epoch;
    assert!(store.install_observer_progress(queue.progress()).is_err());
    assert!(!store.try_park(|| true).await.unwrap()); // Initial reset is unacknowledged.
    assert_eq!(authority.park_calls.load(Ordering::SeqCst), 0);
    ack(&mut queue, epoch);
    store.append(event("first")).await.unwrap();
    assert!(!store.try_park(|| true).await.unwrap()); // Empty queue is not caught up.
    catch_up(&store, &mut queue).await;
    let first_frontier = queue.through();
    let mut backdated = event("second");
    backdated.timestamp -= chrono::Duration::days(365);
    store.append(backdated).await.unwrap();
    assert!(!store.try_park(|| true).await.unwrap()); // Timestamp order cannot hide it.
    assert_eq!(authority.park_calls.load(Ordering::SeqCst), 0);
    catch_up(&store, &mut queue).await;
    assert!(queue.through() > first_frontier);

    authority.park_mode.store(1, Ordering::SeqCst);
    assert!(!store.try_park(|| true).await.unwrap()); // Explicit busy safely reopens.
    assert!(!store.ownership_lost());
    assert!(queue.try_stage(&[], &[draft()], false).unwrap());
    assert!(!store.try_park(|| true).await.unwrap()); // Ephemeral-only batch also pins.
    assert_eq!(authority.park_calls.load(Ordering::SeqCst), 1);
    ack(&mut queue, epoch);
    authority.park_mode.store(0, Ordering::SeqCst);
    assert!(store.try_park(|| true).await.unwrap());
    assert!(store.ownership_lost());
    assert!(!queue.try_stage(&[], &[draft()], false).unwrap());
    assert!(queue.begin_publication().is_none());
    assert!(store.query(QueryFilter::default()).await.is_err());
}

#[tokio::test]
async fn native_park_holds_replica_and_queue_through_the_authority_decision() {
    let (authority, store, mut queue) = setup().await;
    ack(&mut queue, store.compute_fence().epoch);
    authority.park_mode.store(3, Ordering::SeqCst);
    let parked_store = store.clone();
    let park = tokio::spawn(async move { parked_store.try_park(|| true).await });
    tokio::time::timeout(Duration::from_secs(5), authority.park_entered.notified())
        .await
        .unwrap();
    assert!(store.replica.try_lock().is_err());
    assert!(!queue.try_stage(&[], &[draft()], false).unwrap());
    assert!(!queue.is_pending());

    // Poll the actual write once: it MUST wait on the native replica mutex.
    let writer = store.append(event("must-not-write-after-park"));
    tokio::pin!(writer);
    assert!(poll_fn(|cx| Poll::Ready(writer.as_mut().poll(cx).is_pending())).await);
    authority.park_release.notify_one();
    assert!(park.await.unwrap().unwrap());
    assert!(writer.await.is_err());
    let replacement = RemoteRuntimeStore::connect_owned(authority).await.unwrap();
    assert!(replacement
        .query(QueryFilter::default())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn cancellation_during_park_never_reopens_the_old_owner_or_publisher() {
    for mode in [3, 4] {
        // Cancellation before AND after the remote park commit.
        let (authority, store, mut queue) = setup().await;
        ack(&mut queue, store.compute_fence().epoch);
        authority.park_mode.store(mode, Ordering::SeqCst);
        let parked_store = store.clone();
        let park = tokio::spawn(async move { parked_store.try_park(|| true).await });
        tokio::time::timeout(Duration::from_secs(5), authority.park_entered.notified())
            .await
            .unwrap();
        park.abort();
        assert!(park.await.unwrap_err().is_cancelled());
        assert!(store.ownership_lost());
        assert!(!queue.try_stage(&[], &[draft()], false).unwrap());
        assert!(queue.progress().pause().is_none());
        assert!(store.append(event("after-cancellation")).await.is_err());
    }
}

#[tokio::test]
async fn ambiguous_park_receipts_fence_compute_without_changing_durable_facts() {
    for mode in [2, 5] {
        // Neither failure proves that this owner may continue.
        let (authority, store, mut queue) = setup().await;
        ack(&mut queue, store.compute_fence().epoch);
        store.append(event("preserved")).await.unwrap();
        catch_up(&store, &mut queue).await;
        authority.park_mode.store(mode, Ordering::SeqCst);
        assert!(store.try_park(|| true).await.is_err());
        assert!(store.ownership_lost());
        assert!(!queue.try_stage(&[], &[draft()], false).unwrap());
        // Simulate authority-side lease expiration if commit did not happen.
        authority.state.lock().await.owner = None;
        let replacement = RemoteRuntimeStore::connect_owned(authority).await.unwrap();
        let events = replacement.query(QueryFilter::default()).await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "preserved");
    }
}

#[tokio::test]
async fn invalid_frontier_is_not_parked_and_does_not_fence_a_valid_owner() {
    let authority = Authority::new();
    let store = RemoteRuntimeStore::connect_owned(authority.clone())
        .await
        .unwrap();
    store.complete_recovery().await.unwrap();
    let mut queue = ObserverQueue::new(store.compute_fence(), 1).unwrap();
    ack(&mut queue, store.compute_fence().epoch);
    store.install_observer_progress(queue.progress()).unwrap();
    assert!(store
        .try_park(|| true)
        .await
        .unwrap_err()
        .to_string()
        .contains("ahead"));
    assert_eq!(authority.park_calls.load(Ordering::SeqCst), 0);
    assert!(!store.ownership_lost());
    assert!(queue.progress().pause().is_some());
    assert!(store
        .query(QueryFilter::default())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn process_activity_rechecked_after_observer_frontier_read_defers_park() {
    let (authority, store, mut queue) = setup().await;
    ack(&mut queue, store.compute_fence().epoch);
    let checks = AtomicUsize::new(0);
    assert!(!store
        .try_park(|| checks.fetch_add(1, Ordering::SeqCst) < 2)
        .await
        .unwrap());
    assert_eq!(checks.load(Ordering::SeqCst), 3);
    assert_eq!(authority.park_calls.load(Ordering::SeqCst), 0);
    assert!(!store.ownership_lost());
    assert!(queue.progress().pause().is_some());
    assert!(queue.try_stage(&[], &[draft()], false).unwrap());
}

#[tokio::test]
async fn barrier_cannot_certify_a_different_compute_owner_or_epoch() {
    let authority = Authority::new();
    let store = RemoteRuntimeStore::connect_owned(authority).await.unwrap();
    let fence = store.compute_fence();
    for wrong in [
        Fence {
            owner_id: "another-agent-owner".into(),
            epoch: fence.epoch,
        },
        Fence {
            owner_id: fence.owner_id.clone(),
            epoch: fence.epoch + 1,
        },
    ] {
        let queue = ObserverQueue::new(wrong, 0).unwrap();
        assert!(store.install_observer_progress(queue.progress()).is_err());
    }
    let queue = ObserverQueue::new(fence, 0).unwrap();
    store.install_observer_progress(queue.progress()).unwrap();
}

// These execute the actual SQLite operation and journal. Only transport
// receipts are injected; no result/lease is synthesized by a model or UI.
#[tokio::test]
async fn remote_event_notifications_wait_for_remote_receipts_without_idle_polling() {
    for mode in [1, 2] {
        let (authority, store, _queue) = setup().await;
        let before_subscription = authority.head_calls.load(Ordering::SeqCst);
        let mut changes = store.subscribe_event_changes().unwrap();
        assert_eq!(
            authority.head_calls.load(Ordering::SeqCst),
            before_subscription
        );
        let checkpoint = store.event_tail_checkpoint().await.unwrap();
        assert!(!changes.has_changed().unwrap());
        authority.commit_mode.store(mode, Ordering::SeqCst);
        let writer = store.clone();
        let task = tokio::spawn(async move { writer.append(event("notification-receipt")).await });
        tokio::time::timeout(Duration::from_secs(5), authority.commit_entered.notified())
            .await
            .unwrap();
        assert!(!task.is_finished());
        assert!(
            !changes.has_changed().unwrap(),
            "neither speculative SQLite state nor a held remote receipt may wake the observer"
        );
        authority.commit_release.notify_one();
        task.await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(5), changes.changed())
            .await
            .unwrap()
            .unwrap();
        let page = store.read_event_tail_page(&checkpoint, 7).await.unwrap();
        assert_eq!(page.records.len(), 1);
        assert_eq!(page.records[0].id, "notification-receipt");
        assert!(!page.has_more);
        changes.borrow_and_update();
        assert!(store
            .read_event_tail_page(&page.next, 7)
            .await
            .unwrap()
            .records
            .is_empty());
        let heads = authority.head_calls.load(Ordering::SeqCst);
        let commits = authority.commit_calls.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!changes.has_changed().unwrap());
        assert_eq!(authority.head_calls.load(Ordering::SeqCst), heads);
        assert_eq!(authority.commit_calls.load(Ordering::SeqCst), commits);
        store.lost.store(true, Ordering::Release);
        assert!(store.subscribe_event_changes().is_err());
    }
}

#[tokio::test]
async fn remote_execution_uses_one_authority_roundtrip_per_cached_operation() {
    let (authority, store, _queue) = setup().await;
    authority.head_calls.store(0, Ordering::SeqCst);
    authority.commit_calls.store(0, Ordering::SeqCst);
    store.append(event("committed")).await.unwrap();
    assert_eq!(authority.commit_calls.load(Ordering::SeqCst), 1);
    assert_eq!(authority.head_calls.load(Ordering::SeqCst), 0);
    assert_eq!(store.query(QueryFilter::default()).await.unwrap().len(), 1);
    assert_eq!(authority.head_calls.load(Ordering::SeqCst), 1);
    assert_eq!(authority.commit_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn remote_execution_does_not_deliver_locally_computed_results_after_revocation() {
    for write in [false, true] {
        let (authority, store, _queue) = setup().await;
        store.append(event("existing")).await.unwrap();
        let revoked = authority.clone();
        let result = store
            .execute("test", |local| async move {
                let result = local.query(QueryFilter::default()).await.unwrap();
                if write {
                    local.append(event("must-not-escape")).await.unwrap();
                }
                revoked.state.lock().await.owner = None;
                result
            })
            .await;
        assert!(result.unwrap_err().to_string().contains("fenced"));
        assert!(store.replica.lock().await.is_none());
        let replacement = RemoteRuntimeStore::connect_owned(authority).await.unwrap();
        let events = replacement.query(QueryFilter::default()).await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "existing");
    }
}

#[tokio::test]
async fn remote_execution_validates_the_exact_read_snapshot_and_write_base() {
    for write in [false, true] {
        let (authority, store, _queue) = setup().await;
        let other = RemoteRuntimeStore::connect(authority.clone(), store.compute_fence())
            .await
            .unwrap();
        let result = store
            .execute("test", |local| async move {
                let result = local.query(QueryFilter::default()).await.unwrap();
                if write {
                    local.append(event("rejected-local-write")).await.unwrap();
                }
                other
                    .append(event("concurrent-authority-write"))
                    .await
                    .unwrap();
                result
            })
            .await;
        assert!(result.is_err());
        assert!(store.replica.lock().await.is_none());
        let events = store.query(QueryFilter::default()).await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "concurrent-authority-write");
    }
}

#[tokio::test]
async fn remote_execution_cancellation_and_lost_receipts_never_promote_speculation() {
    for mode in [1, 2, 3] {
        let (authority, store, _queue) = setup().await;
        let mut changes = store.subscribe_event_changes().unwrap();
        authority.commit_mode.store(mode, Ordering::SeqCst);
        let writer = store.clone();
        let task = tokio::spawn(async move { writer.append(event("uncertain")).await });
        if mode != 3 {
            tokio::time::timeout(Duration::from_secs(5), authority.commit_entered.notified())
                .await
                .unwrap();
            assert!(!task.is_finished());
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
        } else {
            assert!(task.await.unwrap().is_err());
        }
        assert!(!changes.has_changed().unwrap());
        assert!(store.replica.lock().await.is_none());
        let events = store.query(QueryFilter::default()).await.unwrap();
        assert_eq!(events.len(), usize::from(mode != 1));
        assert_eq!(
            changes.has_changed().unwrap(),
            mode != 1,
            "only a newly authority-validated restored revision may announce an uncertain commit"
        );
        changes.borrow_and_update();
        store.append(event("next")).await.unwrap();
        assert!(changes.has_changed().unwrap());
        assert_eq!(
            store.query(QueryFilter::default()).await.unwrap().len(),
            usize::from(mode != 1) + 1
        );
    }
}

#[tokio::test]
async fn remote_execution_commits_bookkeeping_before_returning_a_domain_error() {
    let (authority, store, _queue) = setup().await;
    let changes = store.subscribe_event_changes().unwrap();
    authority.commit_calls.store(0, Ordering::SeqCst);
    let result: Result<Result<(), StoreError>, StoreError> = store
        .execute("test", |local| async move {
            local.append(event("domain-error-bookkeeping")).await?;
            Err("expected domain error".into())
        })
        .await;
    assert_eq!(
        result.unwrap().unwrap_err().to_string(),
        "expected domain error"
    );
    assert_eq!(authority.commit_calls.load(Ordering::SeqCst), 1);
    assert!(changes.has_changed().unwrap());
    assert_eq!(store.query(QueryFilter::default()).await.unwrap().len(), 1);
}

#[tokio::test]
async fn remote_execution_never_delivers_a_read_under_a_changed_schema() {
    let (authority, store, _queue) = setup().await;
    let result = store
        .execute("test", |local| async move {
            let result = local.query(QueryFilter::default()).await.unwrap();
            authority.state.lock().await.head.schema = Some("incompatible-schema".into());
            result
        })
        .await;
    assert!(result.unwrap_err().to_string().contains("schema mismatch"));
    assert!(store.replica.lock().await.is_none());
}

#[tokio::test]
async fn cold_start_explicitly_migrates_legacy_discussion_snapshot_to_session_lanes() {
    use crate::memory::{
        NewAgent, NewCognitiveContext, NewSession, SessionDirectoryStore, SessionMountKind,
        SessionTimelineStore,
    };

    // Build a realistic snapshot from a fresh Replica, then transform its
    // records into a legacy pre-Session-Lane remote snapshot (session_discussions,
    // session_discussion_roots, legacy discussion event payload & request_fingerprint,
    // missing 20261205_02_session_lane_payloads migration, and an older 64-hex schema hash).
    let builder = Replica::create().await.unwrap();
    builder
        .store
        .create_agent_bundle(
            NewAgent {
                id: "agent-mig".into(),
                title: "Agent".into(),
                root_context_id: "ctx-mig".into(),
            },
            NewCognitiveContext {
                id: "ctx-mig".into(),
                agent_id: "agent-mig".into(),
                title: "Context".into(),
            },
            NewSession {
                id: "sess-mig".into(),
                agent_id: "agent-mig".into(),
                context_id: "ctx-mig".into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let legacy_req = serde_json::json!({
        "io_version": "1",
        "client_message_id": "lane-remote-1",
        "message": {
            "format": { "id": "morphz.chat", "version": "1" },
            "content": { "encoding": "utf8", "value": "legacy hosted discussion" }
        },
        "discussion": {
            "id": "lane-remote-1",
            "publish_to_session": false,
            "source": {
                "key": "doc:remote",
                "title": "Remote Doc",
                "text": "Remote Excerpt",
                "locator": { "kind": "doc" }
            }
        }
    });
    let legacy_payload = serde_json::json!({
        "context_id": "ctx-mig",
        "session_id": "sess-mig",
        "principal_id": "principal-1",
        "text": "legacy hosted discussion",
        "discussion": legacy_req["discussion"].clone(),
        "session_io": {
            "request": legacy_req,
            "request_fingerprint": "legacy-remote-fp",
            "binding": {
                "io_version": "1",
                "limits": crate::session_io::Limits::default(),
                "input": {
                    "format": { "id": "morphz.chat", "version": "1", "encoding": "utf8" },
                    "validation": "registered",
                    "schema_validation": "none",
                    "definition": null
                },
                "accept_formats": [],
                "required_formats": [],
                "execution": null,
                "resources": []
            }
        }
    });
    sqlx::query(
        "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,context_id,main_presentation,lane_id) \
         VALUES ('evt-main-1','2026-11-04T00:30:00Z','User','user_message','chat/user_message','{\"context_id\":\"ctx-mig\",\"session_id\":\"sess-mig\",\"text\":\"ordinary main message\"}','sess-mig','ctx-mig',1,NULL)",
    )
    .execute(builder.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,context_id,main_presentation,lane_id) \
         VALUES ('evt-remote-1','2026-11-04T01:00:00Z','User','session_message','chat/user_message',?,'sess-mig','ctx-mig',0,'lane-remote-1')",
    )
    .bind(serde_json::to_string(&legacy_payload).unwrap())
    .execute(builder.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final,metadata_only,lane_id,main_visible) \
         VALUES ('sess-mig','entry-main-1','evt-main-1',1,'evt-main-1',500,'input',1,0,NULL,1), \
                ('sess-mig','entry-lane-1','evt-remote-1',2,'evt-remote-1',1000,'input',1,0,'lane-remote-1',0)",
    )
    .execute(builder.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO session_message_requests(session_id,client_message_id,event_id,request_fingerprint,created_at,lane_id) \
         VALUES ('sess-mig','lane-remote-1','evt-remote-1','legacy-remote-fp','2026-11-04T01:00:00Z','lane-remote-1')",
    )
    .execute(builder.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO session_lanes(session_id,id,principal_id,context_id,source_event_id,source_key,title,preview,locator_json,main_visible,created_at_micros) \
         VALUES ('sess-mig','lane-remote-1','principal-1','ctx-mig','evt-remote-1','doc:remote','Remote Doc','Remote Excerpt','{\"kind\":\"doc\"}',0,1000)",
    )
    .execute(builder.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO session_lane_roots(session_id,root_turn_id,lane_id,principal_id,context_id,input_bytes_bound,main_visible) \
         VALUES ('sess-mig','evt-remote-1','lane-remote-1','principal-1','ctx-mig',128,0)",
    )
    .execute(builder.pool())
    .await
    .unwrap();
    sqlx::query("DELETE FROM schema_migrations WHERE version IN (?, ?)")
        .bind(crate::memory::lanes::SESSION_LANE_PAYLOAD_MIGRATION)
        .bind(crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION)
        .execute(builder.pool())
        .await
        .unwrap();

    let legacy_schema = "a".repeat(64);
    let legacy_records = builder
        .seed()
        .await
        .unwrap()
        .into_iter()
        .map(|mut change| {
            change.table = match change.table.as_str() {
                "session_lanes" => "session_discussions".into(),
                "session_lane_roots" => "session_discussion_roots".into(),
                "agent_custom_heads" => "agent_rom_heads".into(),
                "agent_custom_versions" => "agent_rom_versions".into(),
                "agent_custom_command_receipts" => "agent_rom_command_receipts".into(),
                "thread_custom_mounts" => "thread_rom_mounts".into(),
                "thread_custom_bindings" => "thread_rom_bindings".into(),
                _ => change.table,
            };
            change
        })
        .collect::<Vec<_>>();

    let authority = Authority::new();
    {
        let mut state = authority.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema.clone()),
            revision: 7,
            sequence: 0,
        };
        for record in legacy_records {
            state
                .records
                .insert((record.table.clone(), record.key.clone()), record);
        }
    }

    let store = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );

    // Cold start must migrate the legacy discussion snapshot and expose the migrated lane & payload.
    let lane = store
        .session_lane("sess-mig", Some("principal-1"), "lane-remote-1")
        .await
        .unwrap()
        .expect("migrated lane must be readable after cold start");
    assert_eq!(lane.source_key, "doc:remote");
    assert_eq!(lane.title, "Remote Doc");

    // Verify ordinary main-lane message AND private lane message both kept exact visibility & lane assignment.
    let main_events = store
        .query(QueryFilter {
            session_id: Some("sess-mig".into()),
            main_presentation_only: true,
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(main_events.len(), 1);
    assert_eq!(main_events[0].id, "evt-main-1");

    let lane_timeline = store
        .query_scoped_session_timeline(
            "sess-mig",
            Some("principal-1"),
            &crate::lane::TimelineScope::Lane {
                id: "lane-remote-1".into(),
            },
            None,
            10,
            true,
        )
        .await
        .unwrap();
    assert_eq!(lane_timeline.len(), 1);
    assert_eq!(lane_timeline[0].entry_id, "entry-lane-1");

    let main_timeline = store
        .query_scoped_session_timeline(
            "sess-mig",
            Some("principal-1"),
            &crate::lane::TimelineScope::Main,
            None,
            10,
            true,
        )
        .await
        .unwrap();
    assert_eq!(main_timeline.len(), 1);
    assert_eq!(main_timeline[0].entry_id, "entry-main-1");

    let events = store
        .query(QueryFilter {
            session_id: Some("sess-mig".into()),
            lane_id: Some("lane-remote-1".into()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert!(events[0].payload.get("discussion").is_none());
    let accepted: crate::session_io::AcceptedInput =
        serde_json::from_value(events[0].payload.get("session_io").unwrap().clone())
            .expect("migrated hosted event must deserialize into canonical AcceptedInput");
    let expected_fp = accepted.request.fingerprint("principal-1");
    assert_eq!(accepted.request_fingerprint, expected_fp);

    // Remote authority head must now be upgraded to the current schema hash, with old tables tombstoned.
    let state = authority.state.lock().await;
    assert_eq!(state.head.schema.as_deref(), Some(builder.schema.as_str()));
    assert!(state.head.revision > 7);
    assert!(state
        .records
        .keys()
        .all(|(table, _)| table != "session_discussions" && table != "session_discussion_roots"));
    assert!(state
        .records
        .keys()
        .any(|(table, _)| table == "session_lanes"));
}

#[tokio::test]
async fn cold_start_migrates_large_legacy_snapshot_exceeding_8mib_in_bounded_batches() {
    use crate::memory::{
        NewAgent, NewCognitiveContext, NewSession, SessionDirectoryStore, SessionMountKind,
        SessionTimelineStore,
    };

    let builder = Replica::create().await.unwrap();
    builder
        .store
        .create_agent_bundle(
            NewAgent {
                id: "agent-big".into(),
                title: "Agent".into(),
                root_context_id: "ctx-big".into(),
            },
            NewCognitiveContext {
                id: "ctx-big".into(),
                agent_id: "agent-big".into(),
                title: "Context".into(),
            },
            NewSession {
                id: "sess-big".into(),
                agent_id: "agent-big".into(),
                context_id: "ctx-big".into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();

    // 24 legacy discussion events x ~400 KiB = ~9.6 MiB (> 8 MiB MAX_COMMIT_BYTES).
    let large_body = "x".repeat(400_000);
    for idx in 0..24usize {
        let lane_id = format!("lane-big-{idx:02}");
        let event_id = format!("evt-big-{idx:02}");
        let legacy_req = serde_json::json!({
            "io_version": "1",
            "client_message_id": lane_id,
            "message": {
                "format": { "id": "morphz.chat", "version": "1" },
                "content": { "encoding": "utf8", "value": large_body }
            },
            "discussion": {
                "id": lane_id,
                "publish_to_session": false,
                "source": {
                    "key": format!("doc:{idx}"),
                    "title": "Large Doc",
                    "text": "Excerpt",
                    "locator": { "kind": "doc" }
                }
            }
        });
        let legacy_payload = serde_json::json!({
            "context_id": "ctx-big",
            "session_id": "sess-big",
            "principal_id": "principal-big",
            "text": "large legacy discussion",
            "discussion": legacy_req["discussion"].clone(),
            "session_io": {
                "request": legacy_req,
                "request_fingerprint": format!("legacy-fp-{idx}"),
                "binding": {
                    "io_version": "1",
                    "limits": crate::session_io::Limits::default(),
                    "input": {
                        "format": { "id": "morphz.chat", "version": "1", "encoding": "utf8" },
                        "validation": "registered",
                        "schema_validation": "none",
                        "definition": null
                    },
                    "accept_formats": [],
                    "required_formats": [],
                    "execution": null,
                    "resources": []
                }
            }
        });
        sqlx::query(
            "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,context_id,main_presentation,lane_id) \
             VALUES (?,'2026-11-04T01:00:00Z','User','session_message','chat/user_message',?,'sess-big','ctx-big',0,?)",
        )
        .bind(&event_id)
        .bind(serde_json::to_string(&legacy_payload).unwrap())
        .bind(&lane_id)
        .execute(builder.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_message_requests(session_id,client_message_id,event_id,request_fingerprint,created_at,lane_id) \
             VALUES ('sess-big',?,?,?,'2026-11-04T01:00:00Z',?)",
        )
        .bind(&lane_id)
        .bind(&event_id)
        .bind(format!("legacy-fp-{idx}"))
        .bind(&lane_id)
        .execute(builder.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_lanes(session_id,id,principal_id,context_id,source_event_id,source_key,title,preview,locator_json,main_visible,created_at_micros) \
             VALUES ('sess-big',?,'principal-big','ctx-big',?,?,'Large Doc','Excerpt','{\"kind\":\"doc\"}',0,?)",
        )
        .bind(&lane_id)
        .bind(&event_id)
        .bind(format!("doc:{idx}"))
        .bind((idx as i64) + 1000)
        .execute(builder.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_lane_roots(session_id,root_turn_id,lane_id,principal_id,context_id,input_bytes_bound,main_visible) \
             VALUES ('sess-big',?,?,'principal-big','ctx-big',400000,0)",
        )
        .bind(&event_id)
        .bind(&lane_id)
        .execute(builder.pool())
        .await
        .unwrap();
    }
    sqlx::query("DELETE FROM schema_migrations WHERE version IN (?, ?)")
        .bind(crate::memory::lanes::SESSION_LANE_PAYLOAD_MIGRATION)
        .bind(crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION)
        .execute(builder.pool())
        .await
        .unwrap();

    let legacy_schema = "b".repeat(64);
    let legacy_records = builder
        .seed()
        .await
        .unwrap()
        .into_iter()
        .map(|mut change| {
            change.table = match change.table.as_str() {
                "session_lanes" => "session_discussions".into(),
                "session_lane_roots" => "session_discussion_roots".into(),
                "agent_custom_heads" => "agent_rom_heads".into(),
                "agent_custom_versions" => "agent_rom_versions".into(),
                "agent_custom_command_receipts" => "agent_rom_command_receipts".into(),
                "thread_custom_mounts" => "thread_rom_mounts".into(),
                "thread_custom_bindings" => "thread_rom_bindings".into(),
                _ => change.table,
            };
            change
        })
        .collect::<Vec<_>>();

    let authority = Authority::new();
    {
        let mut state = authority.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema),
            revision: 1,
            sequence: 0,
        };
        for record in legacy_records {
            state
                .records
                .insert((record.table.clone(), record.key.clone()), record);
        }
    }

    let store = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );
    let lanes = store
        .session_lanes("sess-big", Some("principal-big"), None, None, 50)
        .await
        .unwrap();
    assert_eq!(lanes.len(), 24);
    assert!(
        authority.commit_calls.load(Ordering::SeqCst) >= 4,
        "migration exceeding 8 MiB must split across multiple bounded commits"
    );
    let state = authority.state.lock().await;
    assert_eq!(state.head.schema.as_deref(), Some(builder.schema.as_str()));
    assert!(state
        .records
        .keys()
        .all(|(table, _)| table != "session_discussions" && table != "session_discussion_roots"));
}

#[tokio::test]
async fn cold_start_explicitly_migrates_legacy_agent_rom_snapshot_to_agent_custom() {
    use crate::context::custom::{CustomKey, CustomMutation, PutCustomCommand};
    use crate::memory::{
        CustomStore, NewAgent, NewCognitiveContext, NewSession, NewThread, SessionDirectoryStore,
        SessionMountKind, ThreadKind, ThreadStore, ThreadSupervision,
    };

    let builder = Replica::create().await.unwrap();
    builder
        .store
        .create_agent_bundle(
            NewAgent {
                id: "agent-rom-mig".into(),
                title: "ROM Migrate".into(),
                root_context_id: "ctx-rom-mig".into(),
            },
            NewCognitiveContext {
                id: "ctx-rom-mig".into(),
                agent_id: "agent-rom-mig".into(),
                title: "Context".into(),
            },
            NewSession {
                id: "sess-rom-mig".into(),
                agent_id: "agent-rom-mig".into(),
                context_id: "ctx-rom-mig".into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let cmd = PutCustomCommand {
        command_id: "remote-rom-cmd-1".into(),
        expected_revision: 0,
        key: CustomKey {
            agent_id: "agent-rom-mig".into(),
            namespace: "morphz.profile.agent".into(),
            principal_scope: None,
        },
        schema_tag: "morphz-agent-profile/v2".into(),
        body_sexpr: "(agent-profile (version 2) (identity (name Nora)))".into(),
        authoring_state_sexpr: Some("(editor (draft true))".into()),
        enabled: true,
    };
    let (expected_record, expected_receipt) =
        match builder.store.put_custom(cmd.clone(), "host").await.unwrap() {
            CustomMutation::Committed {
                record,
                receipt,
                duplicate: false,
            } => (record, receipt),
            other => panic!("expected commit: {other:?}"),
        };
    builder
        .store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-rom-mig".into(),
            agent_id: "agent-rom-mig".into(),
            context_id: "ctx-rom-mig".into(),
            session_id: "sess-rom-mig".into(),
            initiating_principal_id: None,
            root_turn_id: "root-rom-mig".into(),
            kind: ThreadKind::Execution,
            executor_kind: "runtime".into(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let expected_mount = builder
        .store
        .bind_thread_custom("thread-rom-mig")
        .await
        .unwrap();

    // Simulate a post-Session-Lane (`has_lanes = true`), pre-Custom-table-rename (`has_custom = false`) remote snapshot.
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION)
        .execute(builder.pool())
        .await
        .unwrap();
    let legacy_schema = "c".repeat(64);
    let legacy_records = builder
        .seed()
        .await
        .unwrap()
        .into_iter()
        .map(|mut change| {
            change.table = match change.table.as_str() {
                "agent_custom_heads" => "agent_rom_heads".into(),
                "agent_custom_versions" => "agent_rom_versions".into(),
                "agent_custom_command_receipts" => "agent_rom_command_receipts".into(),
                "thread_custom_mounts" => "thread_rom_mounts".into(),
                "thread_custom_bindings" => "thread_rom_bindings".into(),
                _ => change.table,
            };
            change
        })
        .collect::<Vec<_>>();

    let authority = Authority::new();
    {
        let mut state = authority.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema),
            revision: 3,
            sequence: 0,
        };
        for record in legacy_records {
            state
                .records
                .insert((record.table.clone(), record.key.clone()), record);
        }
    }

    let store = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );
    assert_eq!(
        store.get_custom(&cmd.key).await.unwrap(),
        Some(expected_record.clone())
    );
    assert_eq!(
        store.get_thread_custom("thread-rom-mig").await.unwrap(),
        Some(expected_mount)
    );
    match store.put_custom(cmd, "host").await.unwrap() {
        CustomMutation::Committed {
            record,
            receipt,
            duplicate: true,
        } => {
            assert_eq!(record, expected_record);
            assert_eq!(receipt, expected_receipt);
        }
        other => panic!("expected duplicate receipt replay after remote migration: {other:?}"),
    }

    let state = authority.state.lock().await;
    assert_eq!(state.head.schema.as_deref(), Some(builder.schema.as_str()));
    assert!(state.records.keys().all(|(table, _)| {
        !table.starts_with("agent_rom_") && !table.starts_with("thread_rom_")
    }));
    for expected_table in [
        "agent_custom_heads",
        "agent_custom_versions",
        "agent_custom_command_receipts",
        "thread_custom_mounts",
        "thread_custom_bindings",
    ] {
        assert!(
            state
                .records
                .keys()
                .any(|(table, _)| table == expected_table),
            "expected {expected_table} in migrated remote authority"
        );
    }
}

#[tokio::test]
async fn cold_start_migrates_5000_custom_versions_with_byte_bounded_sqlite_reads_and_paged_tombstones(
) {
    use crate::context::custom::CustomKey;
    use crate::memory::{
        CustomStore, NewAgent, NewCognitiveContext, NewSession, SessionDirectoryStore,
        SessionMountKind,
    };
    use sha2::Digest;

    let builder = Replica::create().await.unwrap();
    builder
        .store
        .create_agent_bundle(
            NewAgent {
                id: "agent-5k".into(),
                title: "5K Custom Versions".into(),
                root_context_id: "ctx-5k".into(),
            },
            NewCognitiveContext {
                id: "ctx-5k".into(),
                agent_id: "agent-5k".into(),
                title: "Context".into(),
            },
            NewSession {
                id: "sess-5k".into(),
                agent_id: "agent-5k".into(),
                context_id: "ctx-5k".into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();

    // Insert 1 head + 5,000 `agent_custom_versions` rows (~16 KiB each = ~80 MiB total).
    let payload_16k = format!(
        "(agent-profile (version 2) (notes \"{}\"))",
        "x".repeat(16_000)
    );
    let content_hash = format!("{:x}", sha2::Sha256::digest(payload_16k.as_bytes()));
    {
        let mut tx = builder.pool().begin().await.unwrap();
        sqlx::query(
            "INSERT INTO agent_custom_heads(entry_id,agent_id,namespace,principal_scope,current_revision,created_at,updated_at) \
             VALUES ('entry-5k','agent-5k','morphz.profile.agent',NULL,5000,'2026-12-06T00:00:00Z','2026-12-06T00:00:00Z')",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        for rev in 1..=5_000_i64 {
            sqlx::query(
                "INSERT INTO agent_custom_versions(entry_id,revision,schema_tag,canonical_sexpr,canonical_format_version,content_hash,enabled,created_by,created_at,canonical_authoring_state) \
                 VALUES ('entry-5k',?,'morphz-agent-profile/v2',?,1,?,1,'host','2026-12-06T00:00:00Z',NULL)",
            )
            .bind(rev)
            .bind(&payload_16k)
            .bind(&content_hash)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
    }

    // 1. Direct SQLite read-budget check: requesting max_rows=5,000 with max_bytes=4 MiB
    //    must ONLY materialize ~256 rows (~4 MiB) in SQLite, NEVER 5,000 rows (~80 MiB)!
    let (first_batch, first_next) = builder
        .export_table_batch("agent_custom_versions", None, 5_000, 4 * 1024 * 1024)
        .await
        .unwrap();
    let mat_rows = builder.last_export_materialized_rows.load(Ordering::SeqCst);
    let mat_bytes = builder
        .last_export_materialized_bytes
        .load(Ordering::SeqCst);
    assert!(
        (200..=275).contains(&first_batch.len()),
        "expected ~256 rows in first 4 MiB batch, got {}",
        first_batch.len()
    );
    assert!(
        mat_rows <= 275,
        "SQLite read materialized {mat_rows} rows (expected <= 275, never 5,000)"
    );
    assert!(
        mat_bytes <= 4 * 1024 * 1024 + 64 * 1024,
        "SQLite read materialized {mat_bytes} bytes (expected <= ~4 MiB, never ~80 MiB)"
    );
    assert!(first_next.is_some());

    // 2. Full multi-page remote cold-start migration across >40 snapshot pages (~80 MiB):
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION)
        .execute(builder.pool())
        .await
        .unwrap();
    let legacy_schema = "d".repeat(64);
    let legacy_records = builder
        .seed()
        .await
        .unwrap()
        .into_iter()
        .map(|mut change| {
            change.table = match change.table.as_str() {
                "agent_custom_heads" => "agent_rom_heads".into(),
                "agent_custom_versions" => "agent_rom_versions".into(),
                _ => change.table,
            };
            change
        })
        .collect::<Vec<_>>();

    let authority = Authority::new();
    {
        let mut state = authority.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema),
            revision: 1,
            sequence: 0,
        };
        for record in legacy_records {
            state
                .records
                .insert((record.table.clone(), record.key.clone()), record);
        }
    }

    let store = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );
    let head_custom = store
        .get_custom(&CustomKey {
            agent_id: "agent-5k".into(),
            namespace: "morphz.profile.agent".into(),
            principal_scope: None,
        })
        .await
        .unwrap()
        .expect("migrated 5,000th revision must exist");
    assert_eq!(head_custom.revision, 5_000);
    assert_eq!(head_custom.canonical_sexpr, payload_16k);

    assert!(
        (40..=50).contains(&authority.page_calls.load(Ordering::SeqCst)),
        "5,000 legacy keys fit inside the fixed 256 KiB buffer and must not re-download snapshot pages (got {} page calls)",
        authority.page_calls.load(Ordering::SeqCst)
    );
    let max_tombstones = authority.max_tombstones_in_commit.load(Ordering::SeqCst);
    assert!(
        (1..=2_048).contains(&max_tombstones),
        "expected bounded tombstone commits (<= 2,048 keys per commit), got {max_tombstones}"
    );

    let state = authority.state.lock().await;
    assert_eq!(state.head.schema.as_deref(), Some(builder.schema.as_str()));
    assert!(state
        .records
        .keys()
        .all(|(table, _)| !table.starts_with("agent_rom_")));
    let custom_version_count = state
        .records
        .keys()
        .filter(|(table, _)| table == "agent_custom_versions")
        .count();
    assert_eq!(custom_version_count, 5_000);
}

#[tokio::test]
async fn cold_start_enforces_escaped_json_read_budget_and_never_rescans_unrelated_events_on_cleanup(
) {
    use crate::context::custom::{CustomKey, CustomMutation, PutCustomCommand};
    use crate::memory::{
        CustomStore, NewAgent, NewCognitiveContext, NewSession, SessionDirectoryStore,
        SessionMountKind,
    };

    // Part 1: Runtime-validated Custom body containing ~16,000 backslashes (expands ~2x to ~32 KiB
    // under JSON escaping). `export_table_batch` must enforce `max_bytes = 4 MiB` against the
    // serialized JSON upper bound (materializing <= 4.00 MiB, never ~7.9 MiB).
    let builder = Replica::create().await.unwrap();
    builder
        .store
        .create_agent_bundle(
            NewAgent {
                id: "agent-esc".into(),
                title: "Escaped Custom".into(),
                root_context_id: "ctx-esc".into(),
            },
            NewCognitiveContext {
                id: "ctx-esc".into(),
                agent_id: "agent-esc".into(),
                title: "Context".into(),
            },
            NewSession {
                id: "sess-esc".into(),
                agent_id: "agent-esc".into(),
                context_id: "ctx-esc".into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();

    // Validate via real `put_custom`: keep both `body_sexpr` (<= 8 KiB) and
    // `authoring_state_sexpr` (<= 8 KiB) within the per-field Runtime limit while combining
    // ~7,800 + ~7,800 = ~15.6 KiB of backslash-heavy S-Expr per row (~31 KiB under JSON escaping!).
    let sexpr_literal_backslashes = "\\\\".repeat(3_900);
    let validated_sexpr =
        format!("(agent-profile (version 2) (raw \"p {sexpr_literal_backslashes}\"))");
    let validated_authoring = format!("(editor (draft \"p {sexpr_literal_backslashes}\"))");
    assert!(validated_sexpr.len() <= crate::context::custom::CUSTOM_MAX_ENTRY_BYTES);
    assert!(validated_authoring.len() <= crate::context::custom::CUSTOM_MAX_ENTRY_BYTES);
    let key = CustomKey {
        agent_id: "agent-esc".into(),
        namespace: "morphz.profile.escaped".into(),
        principal_scope: None,
    };
    let committed = match builder
        .store
        .put_custom(
            PutCustomCommand {
                command_id: "esc-cmd-1".into(),
                expected_revision: 0,
                key: key.clone(),
                schema_tag: "morphz-agent-profile/v2".into(),
                body_sexpr: validated_sexpr,
                authoring_state_sexpr: Some(validated_authoring),
                enabled: true,
            },
            "host",
        )
        .await
        .unwrap()
    {
        CustomMutation::Committed { record, .. } => record,
        other => panic!("expected committed backslash Custom: {other:?}"),
    };
    let canonical_authoring = committed
        .canonical_authoring_state
        .clone()
        .expect("canonical authoring state must be retained");
    assert!(
        committed.canonical_sexpr.len() + canonical_authoring.len() >= 15_000,
        "combined canonical S-Expr fields must contain >= 15 KiB of backslashes"
    );

    // Clone that real validated row across 300 versions (~4.7 MiB raw -> ~9.4 MiB JSON).
    {
        let mut tx = builder.pool().begin().await.unwrap();
        let entry_id: String = sqlx::query_scalar(
            "SELECT entry_id FROM agent_custom_heads WHERE agent_id = 'agent-esc'",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        sqlx::query("UPDATE agent_custom_heads SET current_revision = 300 WHERE entry_id = ?")
            .bind(&entry_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        for rev in 2..=300_i64 {
            sqlx::query(
                "INSERT INTO agent_custom_versions(entry_id,revision,schema_tag,canonical_sexpr,canonical_format_version,content_hash,enabled,created_by,created_at,canonical_authoring_state) \
                 VALUES (?,?,'morphz-agent-profile/v2',?,1,?,1,'host','2026-12-06T00:00:00Z',?)",
            )
            .bind(&entry_id)
            .bind(rev)
            .bind(&committed.canonical_sexpr)
            .bind(&committed.content_hash)
            .bind(&canonical_authoring)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
    }

    let max_budget = 4 * 1024 * 1024;
    let (esc_batch, esc_next) = builder
        .export_table_batch("agent_custom_versions", None, 5_000, max_budget)
        .await
        .unwrap();
    let esc_mat_rows = builder.last_export_materialized_rows.load(Ordering::SeqCst);
    let esc_mat_bytes = builder
        .last_export_materialized_bytes
        .load(Ordering::SeqCst);
    assert!(
        esc_mat_bytes <= max_budget,
        "backslash-heavy SQLite read materialized {esc_mat_bytes} bytes, exceeding 4 MiB budget ({max_budget})"
    );
    assert_eq!(
        esc_mat_rows,
        esc_batch.len(),
        "every materialized row must fit inside the batch without discarding excess rows"
    );
    assert!((110..=145).contains(&esc_batch.len()));
    assert!(esc_next.is_some());

    // Part 2: 1,200 unrelated canonical `events` (~9.6 MiB) + BOTH:
    //   (a) 1 legacy `session_discussions` key (buffered, 0 extra RPCs), AND
    //   (b) 16,385 legacy `agent_rom_versions` keys (sits alphabetically right BEFORE `events`
    //       and overflows the 16,384-key buffer by 1..2 keys right at the `events` boundary!).
    // In BOTH cases, `events_rows_paged` across the entire cold-start migration must equal
    // EXACTLY 1,201 (read once during initial restore, ZERO extra `events` rows read during cleanup!).
    for overflow_case in [false, true] {
        let fixture = Replica::create().await.unwrap();
        fixture
            .store
            .create_agent_bundle(
                NewAgent {
                    id: "agent-ev".into(),
                    title: "Events Cleanup".into(),
                    root_context_id: "ctx-ev".into(),
                },
                NewCognitiveContext {
                    id: "ctx-ev".into(),
                    agent_id: "agent-ev".into(),
                    title: "Context".into(),
                },
                NewSession {
                    id: "sess-ev".into(),
                    agent_id: "agent-ev".into(),
                    context_id: "ctx-ev".into(),
                    parent_session_id: None,
                    title: "Session".into(),
                    mount_kind: SessionMountKind::NewBlankContext,
                },
            )
            .await
            .unwrap();

        let event_payload = serde_json::json!({
            "context_id": "ctx-ev",
            "session_id": "sess-ev",
            "text": "y".repeat(7_800)
        })
        .to_string();
        {
            let mut tx = fixture.pool().begin().await.unwrap();
            for idx in 0..1_200_usize {
                sqlx::query(
                    "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,context_id,main_presentation) \
                     VALUES (?,'2026-12-06T00:00:00Z','User','session_message','chat/user_message',?,'sess-ev','ctx-ev',1)",
                )
                .bind(format!("evt-unrel-{idx:04}"))
                .bind(&event_payload)
                .execute(&mut *tx)
                .await
                .unwrap();
            }
            sqlx::query(
                "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,context_id,main_presentation,lane_id) \
                 VALUES ('evt-lane-seed','2026-12-06T00:00:01Z','User','session_message','chat/user_message','{\"context_id\":\"ctx-ev\",\"session_id\":\"sess-ev\"}','sess-ev','ctx-ev',0,'lane-1')",
            )
            .execute(&mut *tx)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO session_lanes(session_id,id,principal_id,context_id,source_event_id,source_key,title,preview,locator_json,main_visible,created_at_micros) \
                 VALUES ('sess-ev','lane-1','p-ev','ctx-ev','evt-lane-seed','doc:1','Doc','Ex','{\"kind\":\"doc\"}',0,100)",
            )
            .execute(&mut *tx)
            .await
            .unwrap();

            if overflow_case {
                // 1 `agent_rom_heads` + 16,385 `agent_rom_versions` = 16,386 legacy keys BEFORE `events`
                // (overflows the 16,384-key buffer right at the `agent_rom_versions` -> `events` boundary!).
                sqlx::query(
                    "INSERT INTO agent_custom_heads(entry_id,agent_id,namespace,principal_scope,current_revision,created_at,updated_at) \
                     VALUES ('entry-ovf','agent-ev','morphz.profile.agent',NULL,16385,'2026-12-06T00:00:00Z','2026-12-06T00:00:00Z')",
                )
                .execute(&mut *tx)
                .await
                .unwrap();
                for rev in 1..=16_385_i64 {
                    sqlx::query(
                        "INSERT INTO agent_custom_versions(entry_id,revision,schema_tag,canonical_sexpr,canonical_format_version,content_hash,enabled,created_by,created_at,canonical_authoring_state) \
                         VALUES ('entry-ovf',?,'morphz-agent-profile/v2','(agent-profile (version 2))',1,'h',1,'host','2026-12-06T00:00:00Z',NULL)",
                    )
                    .bind(rev)
                    .execute(&mut *tx)
                    .await
                    .unwrap();
                }
            }

            sqlx::query("DELETE FROM schema_migrations WHERE version IN (?, ?)")
                .bind(crate::memory::lanes::SESSION_LANE_PAYLOAD_MIGRATION)
                .bind(crate::context::custom::AGENT_CUSTOM_TABLES_MIGRATION)
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }

        let legacy_records = fixture
            .seed()
            .await
            .unwrap()
            .into_iter()
            .map(|mut change| {
                change.table = match change.table.as_str() {
                    "agent_custom_heads" => "agent_rom_heads".into(),
                    "agent_custom_versions" => "agent_rom_versions".into(),
                    "session_lanes" => "session_discussions".into(),
                    _ => change.table,
                };
                change
            })
            .collect::<Vec<_>>();

        let authority = Authority::new();
        {
            let mut state = authority.state.lock().await;
            state.head = Head {
                protocol: PROTOCOL.into(),
                schema: Some("e".repeat(64)),
                revision: 1,
                sequence: 0,
            };
            for record in legacy_records {
                state
                    .records
                    .insert((record.table.clone(), record.key.clone()), record);
            }
        }

        let _store = RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap();

        if overflow_case {
            assert!(
                authority.key_page_calls.load(Ordering::SeqCst) >= 2,
                "overflow cleanup must invoke keys-only `table_keys` RPC"
            );
        } else {
            assert_eq!(authority.key_page_calls.load(Ordering::SeqCst), 0);
        }
        assert_eq!(
            authority.events_rows_paged.load(Ordering::SeqCst),
            1_201,
            "overflow_case={overflow_case}: legacy cleanup re-read unrelated `events` rows!"
        );
        let state = authority.state.lock().await;
        assert!(state.records.keys().all(|(table, _)| {
            !table.starts_with("agent_rom_") && table != "session_discussions"
        }));
    }
}

async fn held_read(
    authority: &Authority,
    store: &Arc<RemoteRuntimeStore>,
    mode: u8,
) -> tokio::task::JoinHandle<Result<Vec<Event>, StoreError>> {
    authority.head_mode.store(mode, Ordering::SeqCst);
    let reader = store.clone();
    let read = tokio::spawn(async move { reader.query(QueryFilter::default()).await });
    tokio::time::timeout(Duration::from_secs(5), authority.head_entered.notified())
        .await
        .unwrap();
    read
}

#[tokio::test]
async fn independent_cached_reads_validate_concurrently_without_sharing_authority() {
    let (authority, store, _queue) = setup().await;
    authority.head_calls.store(0, Ordering::SeqCst);
    let first = held_read(&authority, &store, 1).await;
    let second = tokio::time::timeout(Duration::from_secs(1), store.query(QueryFilter::default()))
        .await
        .expect("a blocked read validation must not serialize an independent read")
        .unwrap();
    assert!(second.is_empty());
    assert!(!first.is_finished());
    assert_eq!(
        authority.head_calls.load(Ordering::SeqCst),
        2,
        "each read validates independently"
    );
    authority.head_release.notify_one();
    assert!(first.await.unwrap().unwrap().is_empty());
}

#[tokio::test]
async fn a_write_waits_for_read_validation_before_advancing_the_snapshot() {
    let (authority, store, _queue) = setup().await;
    authority.commit_calls.store(0, Ordering::SeqCst);
    let read = held_read(&authority, &store, 2).await;
    let computed = Arc::new(Notify::new());
    let done = computed.clone();
    let writer = store.clone();
    let write = tokio::spawn(async move {
        writer
            .execute("test", |local| async move {
                local.append(event("after-read")).await.unwrap();
                done.notify_one();
            })
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), computed.notified())
        .await
        .unwrap();
    assert!(!write.is_finished());
    assert_eq!(authority.commit_calls.load(Ordering::SeqCst), 0);
    authority.head_release.notify_one();
    assert!(read.await.unwrap().unwrap().is_empty());
    write.await.unwrap().unwrap();
    assert_eq!(authority.commit_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        store.query(QueryFilter::default()).await.unwrap()[0].id,
        "after-read"
    );
}

#[tokio::test]
async fn read_failure_or_cancellation_invalidates_a_speculative_waiting_writer() {
    for mode in [1, 2, 3] {
        let (authority, store, _queue) = setup().await;
        authority.commit_calls.store(0, Ordering::SeqCst);
        let read = held_read(&authority, &store, mode).await;
        let computed = Arc::new(Notify::new());
        let done = computed.clone();
        let writer = store.clone();
        let write = tokio::spawn(async move {
            writer
                .execute("test", |local| async move {
                    local.append(event("uncommitted-writer")).await.unwrap();
                    done.notify_one();
                })
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), computed.notified())
            .await
            .unwrap();
        if mode == 3 {
            authority.head_release.notify_one();
            assert!(read
                .await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("receipt lost"));
        } else {
            read.abort();
            assert!(read.await.unwrap_err().is_cancelled());
        }
        assert!(write
            .await
            .unwrap()
            .unwrap_err()
            .to_string()
            .contains("invalidated"));
        assert_eq!(authority.commit_calls.load(Ordering::SeqCst), 0);
        assert!(store.replica.lock().await.is_none());
        assert!(store
            .query(QueryFilter::default())
            .await
            .unwrap()
            .is_empty());
        store.append(event("fresh-writer")).await.unwrap();
        assert_eq!(store.query(QueryFilter::default()).await.unwrap().len(), 1);
    }
}

#[tokio::test]
async fn concurrent_read_validation_rejects_revocation_revision_and_schema_changes() {
    for mutation in ["owner", "revision", "schema"] {
        let (authority, store, _queue) = setup().await;
        let read = held_read(&authority, &store, 1).await;
        // A second call does not reuse the first call's old or pending receipt.
        {
            let mut state = authority.state.lock().await;
            match mutation {
                "owner" => state.owner = None,
                "revision" => state.head.revision += 1,
                "schema" => state.head.schema = Some("changed-schema".into()),
                _ => unreachable!(),
            }
        }
        assert!(store.query(QueryFilter::default()).await.is_err());
        authority.head_release.notify_one();
        assert!(read.await.unwrap().is_err());
        assert!(store.replica.lock().await.is_none());
    }
}

#[tokio::test]
async fn restore_drains_read_validation_after_a_cancelled_local_write() {
    let (authority, store, _queue) = setup().await;
    authority.head_calls.store(0, Ordering::SeqCst);
    let read = held_read(&authority, &store, 1).await;
    let computed = Arc::new(Notify::new());
    let done = computed.clone();
    let writer = store.clone();
    let write = tokio::spawn(async move {
        writer
            .execute("test", |local| async move {
                local.append(event("cancelled-local-write")).await.unwrap();
                done.notify_one();
                std::future::pending::<()>().await;
            })
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), computed.notified())
        .await
        .unwrap();
    write.abort();
    assert!(write.await.unwrap_err().is_cancelled());
    assert!(store.replica.lock().await.is_none());
    let restored = store.query(QueryFilter::default());
    tokio::pin!(restored);
    assert!(poll_fn(|cx| Poll::Ready(restored.as_mut().poll(cx).is_pending())).await);
    assert_eq!(
        authority.head_calls.load(Ordering::SeqCst),
        1,
        "no restore may overlap a pending read"
    );
    authority.head_release.notify_one();
    assert!(read.await.unwrap().unwrap().is_empty());
    assert!(restored.await.unwrap().is_empty());
}

#[tokio::test]
async fn park_drains_read_validation_and_can_be_cancelled_before_its_decision() {
    for cancel in [false, true] {
        let (authority, store, mut queue) = setup().await;
        ack(&mut queue, store.compute_fence().epoch);
        let read = held_read(&authority, &store, 1).await;
        let mut park = Box::pin(store.try_park(|| true));
        assert!(poll_fn(|cx| Poll::Ready(park.as_mut().poll(cx).is_pending())).await);
        assert_eq!(authority.park_calls.load(Ordering::SeqCst), 0);
        if cancel {
            // Drop the owning future, not just its Pin reference.
            drop(park);
            authority.head_release.notify_one();
            assert!(read.await.unwrap().unwrap().is_empty());
            assert!(!store.ownership_lost());
            assert_eq!(authority.park_calls.load(Ordering::SeqCst), 0);
            store.append(event("after-cancelled-park")).await.unwrap();
            continue;
        }
        authority.head_release.notify_one();
        assert!(read.await.unwrap().unwrap().is_empty());
        assert!(park.await.unwrap());
        assert!(store.ownership_lost());
    }
}

async fn setup_pre_batch2_remote_fixture() -> (
    Replica,
    crate::orchestrator::context::MindState,
    String,
    Vec<Change>,
) {
    use crate::context_store::{
        context_state_commitment, context_state_hash, ContextMutationPlan, ContextNodeValue,
        ContextStateMutation,
    };
    use crate::memory::{
        ContextStore, EventStore, NewAgent, NewCognitiveContext, NewSession, SessionDirectoryStore,
        SessionMountKind, SessionProjectionMutation,
    };
    use crate::orchestrator::context::{
        mind_state_hash_v20, ContextFrame, FrameIdentityProvenance, MindState,
    };

    let builder = Replica::create().await.unwrap();
    builder
        .store
        .create_agent_bundle(
            NewAgent {
                id: "agent-b2".into(),
                title: "Batch2 Agent".into(),
                root_context_id: "ctx-b2".into(),
            },
            NewCognitiveContext {
                id: "ctx-b2".into(),
                agent_id: "agent-b2".into(),
                title: "Batch2 Context".into(),
            },
            NewSession {
                id: "sess-b2".into(),
                agent_id: "agent-b2".into(),
                context_id: "ctx-b2".into(),
                parent_session_id: None,
                title: "Batch2 Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();

    let init_evt = event("evt-b2-init");
    builder.store.append(init_evt).await.unwrap();
    let initial = MindState::default();
    builder
        .store
        .initialize_context_state(
            "ctx-b2",
            &initial,
            &context_state_commitment(&initial).unwrap(),
            Some("evt-b2-init"),
            &[],
        )
        .await
        .unwrap();

    let next = MindState {
        version: 1,
        frames: vec![ContextFrame {
            id: "frame-b2".into(),
            body: "(fact cloud-survived-batch2)".into(),
            sources: vec!["evt-b2-commit".into()],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        }],
        ..Default::default()
    };
    let plan = ContextMutationPlan {
        context_id: "ctx-b2".into(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: context_state_hash(&initial).unwrap(),
        next_state_hash: context_state_hash(&next).unwrap(),
        mutations: vec![ContextStateMutation::Upsert {
            value: ContextNodeValue::Frame(next.frames[0].clone()),
            order: Some(0),
        }],
    };
    let mut commit_evt = event("evt-b2-commit");
    commit_evt
        .payload
        .insert("context_id".into(), serde_json::json!("ctx-b2"));
    builder
        .store
        .commit_context_mutation_transaction(
            &commit_evt,
            &[],
            &SessionProjectionMutation::default(),
            &plan,
            &next,
            &context_state_commitment(&next).unwrap(),
            &[],
        )
        .await
        .unwrap();

    let v20_hash = mind_state_hash_v20(&next).unwrap().unwrap();
    assert_ne!(v20_hash, context_state_hash(&next).unwrap());

    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(crate::memory::sqlite::BATCH2_CONTEXTDB_MIGRATION)
        .execute(builder.pool())
        .await
        .unwrap();

    let mut legacy_records = builder
        .seed()
        .await
        .unwrap()
        .into_iter()
        .map(|mut change| {
            change.table = match change.table.as_str() {
                "contextdb_contexts" => "experimental_contextdb_contexts".into(),
                "contextdb_runtime_heads" => "experimental_contextdb_runtime_heads".into(),
                "contextdb_nodes" => "experimental_contextdb_nodes".into(),
                "contextdb_receipts" => "experimental_contextdb_receipts".into(),
                _ => change.table,
            };
            change
        })
        .collect::<Vec<_>>();

    legacy_records.push(Change {
        table: "cognitive_store_control".into(),
        key: "1".into(),
        values: Some(vec![
            vec!["integer".into(), "1".into()],
            vec!["text".into(), "context_db".into()],
            vec!["text".into(), "2026-01-01T00:00:00Z".into()],
        ]),
    });
    legacy_records.push(Change {
        table: "signal_outbox".into(),
        key: "1".into(),
        values: Some(vec![
            vec!["text".into(), "evt-b2-commit".into()],
            vec!["text".into(), "materialized".into()],
            vec!["null".into()],
            vec!["text".into(), "2026-01-01T00:00:00Z".into()],
            vec!["text".into(), "2026-01-01T00:00:01Z".into()],
        ]),
    });
    legacy_records.push(Change {
        table: "mind_projections".into(),
        key: "1".into(),
        values: Some(vec![
            vec!["text".into(), "ctx-b2".into()],
            vec!["integer".into(), "1".into()],
            vec!["text".into(), serde_json::to_string(&next).unwrap()],
            vec!["text".into(), v20_hash.clone()],
            vec!["text".into(), "2026-01-01T00:00:00Z".into()],
        ]),
    });
    legacy_records.push(Change {
        table: "context_heads".into(),
        key: "1".into(),
        values: Some(vec![
            vec!["text".into(), "ctx-b2".into()],
            vec!["integer".into(), "1".into()],
            vec!["text".into(), v20_hash.clone()],
            vec!["text".into(), "evt-b2-commit".into()],
            vec!["text".into(), "2026-01-01T00:00:00Z".into()],
        ]),
    });

    (builder, next, v20_hash, legacy_records)
}

#[tokio::test]
async fn cold_start_migrates_non_empty_pre_batch2_contextdb_snapshot_with_v20_legacy_hashes() {
    use crate::memory::ContextStore;

    let (builder, expected_state, _v20_hash, legacy_records) =
        setup_pre_batch2_remote_fixture().await;
    let legacy_schema = "e".repeat(64);
    let authority = Authority::new();
    {
        let mut state = authority.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema),
            revision: 4,
            sequence: 0,
        };
        for record in legacy_records {
            state
                .records
                .insert((record.table.clone(), record.key.clone()), record);
        }
    }

    let store = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );
    assert_eq!(
        store
            .get_context_state("ctx-b2")
            .await
            .unwrap()
            .unwrap()
            .state,
        expected_state
    );
    drop(store);

    {
        let mut state = authority.state.lock().await;
        assert_eq!(state.head.schema.as_deref(), Some(builder.schema.as_str()));
        for gone in [
            "experimental_contextdb_contexts",
            "experimental_contextdb_runtime_heads",
            "experimental_contextdb_nodes",
            "experimental_contextdb_receipts",
            "cognitive_store_control",
            "signal_outbox",
            "mind_projections",
            "context_heads",
        ] {
            assert!(
                !state.records.keys().any(|(table, _)| table == gone),
                "{gone} must be tombstoned in remote authority"
            );
        }
        for present in [
            "contextdb_contexts",
            "contextdb_runtime_heads",
            "contextdb_nodes",
            "contextdb_receipts",
        ] {
            assert!(
                state.records.keys().any(|(table, _)| table == present),
                "{present} must exist in migrated remote authority"
            );
        }
        state.owner = None;
    }

    let commits_after_migration = authority.commit_calls.load(Ordering::SeqCst);
    // Second cold start on the migrated snapshot takes the same-schema fast path.
    let reopened = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );
    assert_eq!(
        authority.commit_calls.load(Ordering::SeqCst),
        commits_after_migration,
        "second cold start on migrated schema must not run any migration commits"
    );
    assert_eq!(
        reopened
            .get_context_state("ctx-b2")
            .await
            .unwrap()
            .unwrap()
            .state,
        expected_state
    );
}

#[tokio::test]
async fn cold_start_pre_batch2_snapshot_fails_closed_and_resumes_partial_migration() {
    use crate::memory::ContextStore;

    let (builder, expected_state, _v20_hash, legacy_records) =
        setup_pre_batch2_remote_fixture().await;
    let legacy_schema = "f".repeat(64);

    for case in [
        "legacy_control",
        "pending_outbox",
        "divergent_mind_projection",
        "conflicting_dual_contextdb",
        "missing_contextdb_node",
        "tampered_contextdb_meta_head",
    ] {
        let mut records = legacy_records.clone();
        match case {
            "legacy_control" => {
                let rec = records
                    .iter_mut()
                    .find(|r| r.table == "cognitive_store_control")
                    .unwrap();
                rec.values.as_mut().unwrap()[1] = vec!["text".into(), "legacy".into()];
            }
            "pending_outbox" => {
                let rec = records
                    .iter_mut()
                    .find(|r| r.table == "signal_outbox")
                    .unwrap();
                rec.values.as_mut().unwrap()[1] = vec!["text".into(), "pending".into()];
            }
            "divergent_mind_projection" => {
                let mut tampered = expected_state.clone();
                tampered.frames[0].body = "(fact tampered)".into();
                let rec = records
                    .iter_mut()
                    .find(|r| r.table == "mind_projections")
                    .unwrap();
                rec.values.as_mut().unwrap()[2] =
                    vec!["text".into(), serde_json::to_string(&tampered).unwrap()];
            }
            "conflicting_dual_contextdb" => {
                let mut conflicting = records
                    .iter()
                    .find(|r| r.table == "experimental_contextdb_contexts")
                    .unwrap()
                    .clone();
                conflicting.table = "contextdb_contexts".into();
                conflicting.values.as_mut().unwrap()[3] = vec!["integer".into(), "99".into()];
                records.push(conflicting);
            }
            "missing_contextdb_node" => {
                let frame_pos = records
                    .iter()
                    .position(|r| {
                        r.table == "experimental_contextdb_nodes"
                            && r.values.as_ref().is_some_and(|v| {
                                v[2].as_slice() == ["text".to_string(), "morphz/frames".to_string()]
                            })
                    })
                    .unwrap();
                records.remove(frame_pos);
            }
            "tampered_contextdb_meta_head" => {
                let meta = records
                    .iter_mut()
                    .find(|r| {
                        r.table == "experimental_contextdb_nodes"
                            && r.values.as_ref().is_some_and(|v| {
                                v[1].as_slice() == ["text".to_string(), "morphz/meta".to_string()]
                            })
                    })
                    .unwrap();
                let vals = meta.values.as_mut().unwrap();
                let old_body = vals[6][1].clone();
                vals[6][1] = old_body.replace("evt-b2-commit", "evt-b2-tampered");
                assert_ne!(vals[6][1], old_body);
            }
            _ => unreachable!(),
        }

        let authority = Authority::new();
        {
            let mut state = authority.state.lock().await;
            state.head = Head {
                protocol: PROTOCOL.into(),
                schema: Some(legacy_schema.clone()),
                revision: 2,
                sequence: 0,
            };
            for record in records {
                state
                    .records
                    .insert((record.table.clone(), record.key.clone()), record);
            }
        }
        assert!(
            RemoteRuntimeStore::connect_owned(authority.clone())
                .await
                .is_err(),
            "{case} must fail closed"
        );
        assert_eq!(
            authority.commit_calls.load(Ordering::SeqCst),
            0,
            "{case} must not mutate remote authority"
        );
    }

    // Partial Phase A1 crash recovery: exact subset of `contextdb_contexts` alongside full `experimental_contextdb_*`.
    let partial_a1_auth = Authority::new();
    {
        let mut state = partial_a1_auth.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema.clone()),
            revision: 3,
            sequence: 0,
        };
        for record in &legacy_records {
            state
                .records
                .insert((record.table.clone(), record.key.clone()), record.clone());
        }
        let mut copied_ctx = legacy_records
            .iter()
            .find(|r| r.table == "experimental_contextdb_contexts")
            .unwrap()
            .clone();
        copied_ctx.table = "contextdb_contexts".into();
        state.records.insert(
            (copied_ctx.table.clone(), copied_ctx.key.clone()),
            copied_ctx,
        );
    }
    let resumed_a1 = RemoteRuntimeStore::connect_owned(partial_a1_auth.clone())
        .await
        .unwrap();
    assert_eq!(
        resumed_a1
            .get_context_state("ctx-b2")
            .await
            .unwrap()
            .unwrap()
            .state,
        expected_state
    );
    assert_eq!(
        partial_a1_auth.state.lock().await.head.schema.as_deref(),
        Some(builder.schema.as_str())
    );
    drop(resumed_a1);

    // Partial Phase A3 crash recovery: full `contextdb_*` alongside leftover exact `experimental_contextdb_nodes`.
    let partial_a3_auth = Authority::new();
    {
        let mut state = partial_a3_auth.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema),
            revision: 4,
            sequence: 0,
        };
        for record in &legacy_records {
            let mut copy = record.clone();
            copy.table = match copy.table.as_str() {
                "experimental_contextdb_contexts" => "contextdb_contexts".into(),
                "experimental_contextdb_runtime_heads" => "contextdb_runtime_heads".into(),
                "experimental_contextdb_nodes" => "contextdb_nodes".into(),
                "experimental_contextdb_receipts" => "contextdb_receipts".into(),
                _ => copy.table,
            };
            state
                .records
                .insert((copy.table.clone(), copy.key.clone()), copy);
        }
        for leftover in legacy_records
            .iter()
            .filter(|r| r.table == "experimental_contextdb_nodes")
        {
            state.records.insert(
                (leftover.table.clone(), leftover.key.clone()),
                leftover.clone(),
            );
        }
    }
    let resumed_a3 = RemoteRuntimeStore::connect_owned(partial_a3_auth.clone())
        .await
        .unwrap();
    assert_eq!(
        resumed_a3
            .get_context_state("ctx-b2")
            .await
            .unwrap()
            .unwrap()
            .state,
        expected_state
    );
    let final_state = partial_a3_auth.state.lock().await;
    assert_eq!(
        final_state.head.schema.as_deref(),
        Some(builder.schema.as_str())
    );
    assert!(
        !final_state
            .records
            .keys()
            .any(|(t, _)| t == "experimental_contextdb_nodes"),
        "leftover experimental_contextdb_nodes must be tombstoned"
    );
}

#[tokio::test]
async fn cold_start_batch2_migration_preserves_zero_negative_and_min_i64_rowids() {
    use crate::memory::ContextStore;

    let (builder, expected_state, _v20_hash, legacy_records) =
        setup_pre_batch2_remote_fixture().await;
    let legacy_schema = "a".repeat(64);

    // Remap experimental_contextdb_nodes rowids across i64::MIN, -42, 0, 1, ... and add
    // receipts at i64::MIN, -42, 0, and 1 so zero / negative keys are exercised on both tables.
    let target_node_keys = [i64::MIN, -42, 0, 1];
    let mut node_idx = 0usize;
    let mut next_pos_key = 2i64;
    let mut expected_node_count = 0usize;
    let mut remapped_records = Vec::new();
    for mut record in legacy_records {
        if record.table == "experimental_contextdb_nodes" {
            let new_key = if node_idx < target_node_keys.len() {
                let key = target_node_keys[node_idx];
                node_idx += 1;
                key
            } else {
                let key = next_pos_key;
                next_pos_key += 1;
                key
            };
            record.key = new_key.to_string();
            expected_node_count += 1;
        }
        remapped_records.push(record);
    }
    assert!(
        expected_node_count >= 4,
        "fixture must contain at least 4 nodes to cover i64::MIN, -42, 0, and 1"
    );
    for (idx, rowid_key) in [i64::MIN, -42_i64, 0_i64, 1_i64].into_iter().enumerate() {
        remapped_records.push(Change {
            table: "experimental_contextdb_receipts".into(),
            key: rowid_key.to_string(),
            values: Some(vec![
                vec!["text".into(), "ctx-b2".into()],
                vec!["text".into(), format!("idem-neg-{idx}")],
                vec!["text".into(), format!("req-hash-{idx}")],
                vec![
                    "text".into(),
                    serde_json::json!({"context_id": "ctx-b2", "revision": 1}).to_string(),
                ],
                vec!["text".into(), "2026-01-01T00:00:00Z".into()],
            ]),
        });
    }

    let authority = Authority::new();
    {
        let mut state = authority.state.lock().await;
        state.head = Head {
            protocol: PROTOCOL.into(),
            schema: Some(legacy_schema),
            revision: 1,
            sequence: 0,
        };
        for record in remapped_records {
            state
                .records
                .insert((record.table.clone(), record.key.clone()), record);
        }
    }

    let store = Arc::new(
        RemoteRuntimeStore::connect_owned(authority.clone())
            .await
            .unwrap(),
    );
    assert_eq!(
        store
            .get_context_state("ctx-b2")
            .await
            .unwrap()
            .unwrap()
            .state,
        expected_state
    );
    drop(store);

    {
        let mut state = authority.state.lock().await;
        assert_eq!(state.head.schema.as_deref(), Some(builder.schema.as_str()));
        let migrated_nodes = state
            .records
            .keys()
            .filter(|(table, _)| table == "contextdb_nodes")
            .count();
        assert_eq!(
            migrated_nodes, expected_node_count,
            "zero/negative/i64::MIN rowids must not be dropped during node export"
        );
        let migrated_receipts: Vec<Change> = state
            .records
            .iter()
            .filter(|((table, _), _)| table == "contextdb_receipts")
            .map(|(_, ch)| ch.clone())
            .collect();
        for idx in 0..4 {
            assert!(
                migrated_receipts.iter().any(|ch| {
                    ch.values
                        .as_ref()
                        .is_some_and(|v| v[1] == vec!["text".into(), format!("idem-neg-{idx}")])
                }),
                "receipt idem-neg-{idx} must survive zero/negative/i64::MIN migration"
            );
        }
        for old_table in [
            "experimental_contextdb_nodes",
            "experimental_contextdb_receipts",
            "mind_projections",
            "context_heads",
        ] {
            assert!(
                !state.records.keys().any(|(t, _)| t == old_table),
                "{old_table} must be tombstoned after complete export"
            );
        }
        state.owner = None;
    }

    let reopened = RemoteRuntimeStore::connect_owned(authority.clone())
        .await
        .unwrap();
    assert_eq!(
        reopened
            .get_context_state("ctx-b2")
            .await
            .unwrap()
            .unwrap()
            .state,
        expected_state
    );
}

#[tokio::test]
async fn read_scope_coalesces_many_reads_into_single_head_rpc() {
    let (authority, store, _queue) = setup().await;
    store.append(event("scoped-read-1")).await.unwrap();

    let before_empty = authority.head_calls.load(Ordering::SeqCst);
    let empty_value = store.with_read_scope(async { 42usize }).await.unwrap();
    assert_eq!(empty_value, 42);
    assert_eq!(
        authority.head_calls.load(Ordering::SeqCst),
        before_empty,
        "an empty read scope must issue zero head() RPCs"
    );

    let before_batch = authority.head_calls.load(Ordering::SeqCst);
    let batch_count = store
        .with_read_scope(async {
            let mut total = 0usize;
            for _ in 0..8 {
                let events = store.query(QueryFilter::default()).await.unwrap();
                total += events.len();
            }
            let nested = store
                .with_read_scope(async {
                    let a = store.query(QueryFilter::default()).await.unwrap().len();
                    let b = store.event_tail_checkpoint().await.unwrap();
                    assert!(b.sequence >= 1);
                    a
                })
                .await
                .unwrap();
            total + nested
        })
        .await
        .unwrap();
    assert_eq!(batch_count, 9);
    assert_eq!(
        authority.head_calls.load(Ordering::SeqCst),
        before_batch + 1,
        "ten reads across nested read scopes must coalesce into one trailing head() RPC"
    );

    let before_single = authority.head_calls.load(Ordering::SeqCst);
    assert_eq!(store.query(QueryFilter::default()).await.unwrap().len(), 1);
    assert_eq!(
        authority.head_calls.load(Ordering::SeqCst),
        before_single + 1,
        "reads outside a scope must preserve per-call head() validation"
    );
}

#[tokio::test]
async fn read_scope_fails_closed_when_final_head_fails_or_mismatches() {
    let (authority, store, _queue) = setup().await;
    store.append(event("scoped-fail-1")).await.unwrap();

    let leaked_or_err = store
        .with_read_scope(async {
            let rows = store.query(QueryFilter::default()).await.unwrap();
            assert_eq!(rows.len(), 1);
            // Simulate remote revision drift before the single trailing head() check.
            authority.state.lock().await.head.revision += 1;
            rows
        })
        .await;
    assert!(
        leaked_or_err.is_err(),
        "stale read scope must fail closed instead of returning unvalidated rows"
    );

    // The failed ReadValidation must also invalidate the speculative replica so
    // a subsequent read restores from the authoritative state cleanly.
    let restored_rows = store.query(QueryFilter::default()).await.unwrap();
    assert_eq!(restored_rows.len(), 1);

    let failed_transport = store
        .with_read_scope(async {
            let rows = store.query(QueryFilter::default()).await.unwrap();
            authority.state.lock().await.owner = None;
            rows
        })
        .await;
    assert!(
        failed_transport.is_err(),
        "read scope must fail closed when final head() transport check is rejected"
    );
}

#[tokio::test]
async fn read_scope_does_not_validate_old_rows_with_a_new_local_revision() {
    for read_again in [false, true] {
        let (_, store, _) = setup().await;
        store.append(event("scoped-before")).await.unwrap();
        let result = store
            .with_read_scope(async {
                let initial = store.query(QueryFilter::default()).await.unwrap();
                assert_eq!(initial.len(), 1);
                let writer = Arc::clone(&store);
                tokio::spawn(async move { writer.append(event("scoped-outside")).await })
                    .await
                    .unwrap()
                    .unwrap();
                if read_again {
                    let _ = store.query(QueryFilter::default()).await;
                }
                initial
            })
            .await;
        assert!(
            result.is_err(),
            "an independent write cannot validate earlier scoped rows (read_again={read_again})"
        );
        assert_eq!(store.query(QueryFilter::default()).await.unwrap().len(), 2);
    }
}

#[tokio::test]
async fn read_scope_does_not_commit_from_a_changed_base() {
    let (authority, store, _) = setup().await;
    store.append(event("scoped-before")).await.unwrap();
    let before = authority.commit_calls.load(Ordering::SeqCst);
    let result = store
        .with_read_scope(async {
            assert_eq!(store.query(QueryFilter::default()).await.unwrap().len(), 1);
            let writer = Arc::clone(&store);
            tokio::spawn(async move { writer.append(event("scoped-outside")).await })
                .await
                .unwrap()
                .unwrap();
            store.append(event("scoped-must-not-commit")).await
        })
        .await;
    assert_eq!(
        authority.commit_calls.load(Ordering::SeqCst),
        before + 1,
        "only the independent writer may commit; the scoped write has a stale base"
    );
    assert!(result.is_err());
    assert_eq!(store.query(QueryFilter::default()).await.unwrap().len(), 2);
}

#[tokio::test]
async fn read_scope_with_interleaved_write_does_not_deadlock() {
    let (authority, store, _queue) = setup().await;
    store.append(event("scoped-init")).await.unwrap();

    let before = authority.head_calls.load(Ordering::SeqCst);
    let before_commits = authority.commit_calls.load(Ordering::SeqCst);
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        store.with_read_scope(async {
            let initial = store.query(QueryFilter::default()).await.unwrap();
            assert_eq!(initial.len(), 1);
            let _ = store.event_tail_checkpoint().await.unwrap();
            store.append(event("scoped-interleaved")).await.unwrap();
            let after_write = store.query(QueryFilter::default()).await.unwrap();
            let second_read = store.query(QueryFilter::default()).await.unwrap();
            (initial.len(), after_write.len(), second_read.len())
        }),
    )
    .await
    .expect("interleaved read scope must not deadlock")
    .unwrap();
    assert_eq!(result, (1, 2, 2));
    assert_eq!(
        authority.commit_calls.load(Ordering::SeqCst),
        before_commits + 1
    );
    assert_eq!(
        authority.head_calls.load(Ordering::SeqCst),
        before + 1,
        "commit validates preceding reads, leaving one trailing head() for post-write reads"
    );
}

#[tokio::test]
async fn cognitive_fork_schema_upgrade_only_accepts_direct_predecessor_once() {
    for valid in [false, true] {
        let builder = Replica::create().await.unwrap();
        for marker in FORK_MIGRATIONS {
            sqlx::query("DELETE FROM schema_migrations WHERE version=?")
                .bind(marker)
                .execute(builder.pool())
                .await
                .unwrap();
        }
        let authority = Authority::new();
        {
            let mut state = authority.state.lock().await;
            state.head = Head {
                protocol: PROTOCOL.into(),
                schema: Some(if valid {
                    builder.before_fork_schema.clone()
                } else {
                    "a".repeat(64)
                }),
                revision: 7,
                sequence: 0,
            };
            for record in builder.seed().await.unwrap() {
                state
                    .records
                    .insert((record.table.clone(), record.key.clone()), record);
            }
        }
        let upgraded = RemoteRuntimeStore::connect_owned(authority.clone()).await;
        if !valid {
            assert!(upgraded.is_err());
            assert_eq!(authority.state.lock().await.head.revision, 7);
            continue;
        }
        let store = upgraded.unwrap();
        store.complete_recovery().await.unwrap();
        assert!(store.try_park(|| true).await.unwrap());
        drop(store);
        let head = authority.state.lock().await.head.clone();
        assert_eq!(head.schema.as_ref(), Some(&builder.schema));
        assert_eq!(head.revision, 8);
        drop(
            RemoteRuntimeStore::connect_owned(authority.clone())
                .await
                .unwrap(),
        );
        assert_eq!(authority.state.lock().await.head, head);
    }
}
