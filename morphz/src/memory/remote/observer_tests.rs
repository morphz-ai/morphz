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
        let state = self.owned(fence).await?;
        assert_eq!(state.head.revision, revision);
        assert!(after.is_none());
        Ok(Page {
            head: state.head.clone(),
            records: state.records.values().cloned().collect(),
            next: None,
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
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(crate::memory::lanes::SESSION_LANE_PAYLOAD_MIGRATION)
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
            if change.table == "session_lanes" {
                change.table = "session_discussions".into();
            } else if change.table == "session_lane_roots" {
                change.table = "session_discussion_roots".into();
            }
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
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(crate::memory::lanes::SESSION_LANE_PAYLOAD_MIGRATION)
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
            if change.table == "session_lanes" {
                change.table = "session_discussions".into();
            } else if change.table == "session_lane_roots" {
                change.table = "session_discussion_roots".into();
            }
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
