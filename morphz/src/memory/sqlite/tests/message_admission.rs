use super::*;

const A: &str = "identity-session-a1";
const B: &str = "identity-session-a2";
const OWNER: &str = "input-owner";
type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

async fn fixture() -> TestResult<(TempSqliteDb, SqliteStore)> {
    let file = TempSqliteDb::new()?;
    let store =
        SqliteStore::new_for_runtime(file.path().to_str().unwrap(), &Default::default(), true)
            .await?;
    assert!(
        crate::session_io::fence::install_sqlite(file.path())
            .await?
            .installed
    );
    seed_identity_directory(&store).await;
    for s in [A, B] {
        bind_message_test_principal(&store, s, OWNER).await;
    }
    Ok((file, store))
}

async fn submit(db: &SqliteStore, session: &str, id: &str) -> TestResult<MessageClaim> {
    let event = Event::new(
        id.into(),
        "User".into(),
        crate::event::TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        serde_json::json!({"context_id":"identity-context","session_id":session,
            "client_message_id":id,"principal_id":OWNER,"text":id})
        .as_object()
        .unwrap()
        .clone(),
    );
    db.claim_message(session, id, &event, MessageDispatchMode::Parallel)
        .await
}

async fn exists(db: &SqliteStore, id: &str) -> TestResult<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM events WHERE id=?)")
            .bind(id)
            .fetch_one(&db.pool)
            .await?,
    )
}

#[tokio::test]
async fn waiters_do_not_check_out_connections_and_recheck_authority() -> TestResult {
    let (_file, db) = fixture().await?;
    let turn = db.message_writer.acquire().await?;
    let mut canceled = Box::pin(submit(&db, A, "canceled"));
    let mut stale = Box::pin(submit(&db, B, "revoked"));
    assert!(futures_util::poll!(&mut canceled).is_pending());
    assert!(futures_util::poll!(&mut stale).is_pending());
    drop(canceled);
    // All pool slots remain available for other work despite a waiting claim.
    let mut slots = vec![];
    for _ in 0..db.pool.options().get_max_connections() {
        slots.push(tokio::time::timeout(Duration::from_secs(3), db.pool.acquire()).await??);
    }
    let updated = sqlx::query(
        "UPDATE session_principal_bindings SET unbound_at=bound_at
          WHERE session_id=? AND principal_id=?",
    )
    .bind(B)
    .bind(OWNER)
    .execute(&mut *slots[0])
    .await?;
    assert_eq!(updated.rows_affected(), 1);
    drop(slots);
    drop(turn);
    assert!(matches!(
        stale.await?,
        MessageClaim::ForbiddenPrincipal { .. }
    ));
    for id in ["canceled", "revoked"] {
        assert!(!exists(&db, id).await?);
    }
    assert!(matches!(
        submit(&db, A, "later").await?,
        MessageClaim::Accepted { .. }
    ));
    Ok(())
}

#[tokio::test]
async fn queue_wait_respects_timeout_pool_shutdown_and_cancellation() -> TestResult {
    let (_file, db) = fixture().await?;
    let turn = db.message_writer.acquire().await?;
    let mut expired = Box::pin(submit(&db, A, "expired"));
    tokio::time::pause();
    assert!(futures_util::poll!(&mut expired).is_pending());
    tokio::time::advance(db.pool.options().get_acquire_timeout() + Duration::from_secs(1)).await;
    let error = expired.await.unwrap_err();
    tokio::time::resume();
    assert!(matches!(
        error.downcast_ref::<sqlx::Error>(),
        Some(sqlx::Error::PoolTimedOut)
    ));
    assert!(!exists(&db, "expired").await?);
    let mut closed = Box::pin(submit(&db, B, "closed"));
    assert!(futures_util::poll!(&mut closed).is_pending());
    db.pool.close().await;
    let error = tokio::time::timeout(Duration::from_secs(2), closed)
        .await?
        .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<sqlx::Error>(),
        Some(sqlx::Error::PoolClosed)
    ));
    drop(turn);
    assert_eq!(db.message_writer.available_permits(), 1);
    Ok(())
}

#[tokio::test]
async fn duplicate_admissions_commit_once_and_rollback_releases_the_turn() -> TestResult {
    let (_file, db) = fixture().await?;
    sqlx::query(
        "CREATE TRIGGER fail_test BEFORE INSERT ON events WHEN NEW.id='retry'
        BEGIN SELECT RAISE(ABORT,'admission fixture failure'); END",
    )
    .execute(&db.pool)
    .await?;
    let error = submit(&db, A, "retry").await.unwrap_err();
    assert!(error.to_string().contains("admission fixture failure"));
    assert_eq!(db.message_writer.available_permits(), 1);
    sqlx::query("DROP TRIGGER fail_test")
        .execute(&db.pool)
        .await?;
    let (first, second) = tokio::join!(submit(&db, A, "retry"), submit(&db, A, "retry"));
    let (event, existing) = match (first?, second?) {
        (MessageClaim::Accepted { event, .. }, MessageClaim::Existing { event_id })
        | (MessageClaim::Existing { event_id }, MessageClaim::Accepted { event, .. }) => {
            (event, event_id)
        }
        other => panic!("unexpected replay: {other:?}"),
    };
    assert_eq!(event.id, existing);
    assert!(exists(&db, "retry").await?);
    let thread = db.get_thread_by_root("retry").await?.unwrap();
    assert_eq!(
        db.next_pending_thread_signal(&thread.id)
            .await?
            .unwrap()
            .event_id,
        event.id
    );
    Ok(())
}

#[tokio::test]
async fn independent_stores_do_not_share_a_queue_or_bypass_the_database_lock() -> TestResult {
    let (file, db) = fixture().await?;
    let peer =
        SqliteStore::new_for_runtime(file.path().to_str().unwrap(), &Default::default(), true)
            .await?;
    let turn = db.message_writer.acquire().await?;
    // Same file, different store. The local queue must not leak to the peer.
    let accepted = tokio::time::timeout(Duration::from_secs(3), submit(&peer, A, "peer")).await??;
    assert!(matches!(accepted, MessageClaim::Accepted { .. }));
    drop(turn);
    let lock = begin_immediate_sqlite_transaction(&peer.pool).await?;
    let mut pending = Box::pin(submit(&db, B, "behind-external"));
    assert!(
        tokio::time::timeout(Duration::from_millis(30), &mut pending)
            .await
            .is_err()
    );
    assert_eq!(db.message_writer.available_permits(), 0);
    assert!(!exists(&db, "behind-external").await?);
    drop(pending);
    assert_eq!(db.message_writer.available_permits(), 1);
    lock.rollback().await?;
    let claim =
        tokio::time::timeout(Duration::from_secs(4), submit(&db, B, "behind-external")).await??;
    assert!(matches!(claim, MessageClaim::Accepted { .. }));
    assert!(exists(&peer, "behind-external").await?);
    Ok(())
}

#[tokio::test]
async fn queued_claims_keep_order_across_sessions_after_a_canceled_waiter() -> TestResult {
    let (_file, db) = fixture().await?;
    let turn = db.message_writer.acquire().await?;
    let mut one = Box::pin(submit(&db, A, "one"));
    let mut dropped = Box::pin(submit(&db, B, "dropped"));
    let mut two = Box::pin(submit(&db, B, "two"));
    for f in [&mut one, &mut dropped, &mut two] {
        assert!(futures_util::poll!(f).is_pending());
    }
    drop(dropped);
    drop(turn);
    let (b, a) = tokio::join!(two, one);
    for claim in [a?, b?] {
        assert!(matches!(claim, MessageClaim::Accepted { .. }));
    }
    assert!(!exists(&db, "dropped").await?);
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT
       (SELECT rowid FROM events WHERE id='one') < (SELECT rowid FROM events WHERE id='two')"
        )
        .fetch_one(&db.pool)
        .await?
    );
    Ok(())
}

// Same code and file settings on both sides. Extra permits in this
// test only reproduce the original competition for BEGIN IMMEDIATE.
async fn measure(queued: bool, width: usize) -> TestResult<(u128, u128)> {
    let (_file, db) = fixture().await?;
    if !queued {
        db.message_writer.add_permits(7);
    }
    let mut times = vec![];
    let tries = if width > 2 { 72 } else { 144 };
    for i in 0..tries {
        let batch = (0..width)
            .map(|j| (if j % 2 == 0 { A } else { B }, format!("message-{i}-{j}")))
            .collect::<Vec<_>>();
        let start = std::time::Instant::now();
        let results =
            futures_util::future::join_all(batch.iter().map(|(s, id)| submit(&db, s, id))).await;
        let elapsed = start.elapsed().as_nanos();
        for result in results {
            assert!(matches!(result?, MessageClaim::Accepted { .. }));
        }
        if i >= tries / 9 {
            times.push(elapsed);
        }
    }
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM session_message_requests WHERE session_id IN (?,?)",
    )
    .bind(A)
    .bind(B)
    .fetch_one(&db.pool)
    .await?;
    assert_eq!(count as usize, width * tries);
    db.pool.close().await;
    times.sort_unstable();
    Ok((
        times[times.len() / 2] / 1000,
        times[times.len() * 95 / 100] / 1000,
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release measurement on temporary SQLite stores"]
async fn message_admission_cost() -> TestResult {
    if cfg!(debug_assertions) {
        panic!("use --release");
    }
    for round in 0..6 {
        for width in [1, 2, 8] {
            for queued in [round % 2 == 0, round % 2 != 0] {
                let (p50, p95) = measure(queued, width).await?;
                eprintln!(
                    "claim_us round={round} width={width} queued={queued} p50={p50} p95={p95}"
                );
            }
        }
    }
    Ok(())
}
