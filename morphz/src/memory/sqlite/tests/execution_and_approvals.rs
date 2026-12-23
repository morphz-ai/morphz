use super::*;

#[tokio::test]
async fn schedule_control_plane_is_revision_fenced_and_atomic() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();
    let created = seed_schedule(&store, "control").await;
    assert_eq!(created.status, ScheduleStatus::Queued);
    assert_eq!(created.revision, 1);

    assert!(matches!(
        store.pause_schedule(&created.id, 0).await.unwrap(),
        ScheduleMutation::Conflict {
            current: ScheduleRecord { revision: 1, .. }
        }
    ));
    let paused = match store
        .pause_schedule(&created.id, created.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(record) => record,
        other => panic!("unexpected pause result: {other:?}"),
    };
    assert_eq!(paused.status, ScheduleStatus::Paused);
    assert!(matches!(
        store
            .pause_schedule(&created.id, paused.revision)
            .await
            .unwrap(),
        ScheduleMutation::Rejected { .. }
    ));

    let next_due = Utc::now() + chrono::Duration::days(2);
    let rescheduled = match store
        .reschedule_schedule(&created.id, paused.revision, Some(next_due), Some(300))
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(record) => record,
        other => panic!("unexpected reschedule result: {other:?}"),
    };
    assert_eq!(rescheduled.status, ScheduleStatus::Paused);
    assert_eq!(rescheduled.interval_seconds, Some(300));
    assert_eq!(rescheduled.not_before, Some(next_due));
    assert_eq!(
        rescheduled.dependency_thread_ids,
        created.dependency_thread_ids
    );
    let dependency_count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM schedule_dependencies WHERE schedule_id = ?",
    )
    .bind(&created.id)
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert_eq!(dependency_count, 1);

    let resumed = match store
        .resume_schedule(&created.id, rescheduled.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(record) => record,
        other => panic!("unexpected resume result: {other:?}"),
    };
    assert_eq!(resumed.status, ScheduleStatus::Queued);
    assert_eq!(
        store.inspect_schedule(&created.id).await.unwrap().unwrap(),
        resumed
    );
}

#[tokio::test]
async fn schedule_terminal_states_are_irreversible_and_paused_state_persists() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();

    let cancelled_source = seed_schedule(&store, "cancelled").await;
    let cancelled = match store
        .cancel_schedule(&cancelled_source.id, cancelled_source.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(record) => record,
        other => panic!("unexpected cancel result: {other:?}"),
    };
    assert_eq!(cancelled.status, ScheduleStatus::Cancelled);
    assert!(matches!(
        store
            .reschedule_schedule(&cancelled.id, cancelled.revision, Some(Utc::now()), None,)
            .await
            .unwrap(),
        ScheduleMutation::Rejected { .. }
    ));
    assert!(matches!(
        store
            .cancel_schedule(&cancelled.id, cancelled.revision)
            .await
            .unwrap(),
        ScheduleMutation::Rejected { .. }
    ));
    assert!(
        sqlx::query("UPDATE schedules SET status = 'queued' WHERE id = ?")
            .bind(&cancelled.id)
            .execute(&store.pool)
            .await
            .is_err()
    );

    let completed_source = seed_schedule(&store, "completed").await;
    sqlx::query("UPDATE schedules SET status = 'completed', revision = revision + 1 WHERE id = ?")
        .bind(&completed_source.id)
        .execute(&store.pool)
        .await
        .unwrap();
    let completed = store
        .get_schedule(&completed_source.id)
        .await
        .unwrap()
        .unwrap();
    assert!(completed.status.is_terminal());
    assert!(matches!(
        store
            .pause_schedule(&completed.id, completed.revision)
            .await
            .unwrap(),
        ScheduleMutation::Rejected { .. }
    ));
    assert!(matches!(
        store
            .cancel_schedule(&completed.id, completed.revision)
            .await
            .unwrap(),
        ScheduleMutation::Rejected { .. }
    ));
    assert!(
        sqlx::query("UPDATE schedules SET status = 'queued' WHERE id = ?")
            .bind(&completed.id)
            .execute(&store.pool)
            .await
            .is_err()
    );

    let dispatched_source = seed_schedule(&store, "dispatched").await;
    sqlx::query("UPDATE schedules SET status = 'dispatched', revision = revision + 1 WHERE id = ?")
        .bind(&dispatched_source.id)
        .execute(&store.pool)
        .await
        .unwrap();
    let dispatched = store
        .get_schedule(&dispatched_source.id)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        store
            .reschedule_schedule(&dispatched.id, dispatched.revision, Some(Utc::now()), None,)
            .await
            .unwrap(),
        ScheduleMutation::Rejected { .. }
    ));
    assert!(matches!(
        store
            .cancel_schedule(&dispatched.id, dispatched.revision)
            .await
            .unwrap(),
        ScheduleMutation::Rejected { .. }
    ));

    let persistent_source = seed_schedule(&store, "persistent").await;
    let persistent_paused = match store
        .pause_schedule(&persistent_source.id, persistent_source.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(record) => record,
        other => panic!("unexpected persistent pause result: {other:?}"),
    };
    store.pool.close().await;
    drop(store);

    let reopened = SqliteStore::new(path).await.unwrap();
    assert_eq!(
        reopened
            .inspect_schedule(&persistent_paused.id)
            .await
            .unwrap()
            .unwrap(),
        persistent_paused
    );
    assert_eq!(
        reopened
            .get_schedule(&cancelled.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Cancelled
    );
    assert_eq!(
        reopened
            .get_schedule(&completed.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Completed
    );
}

#[tokio::test]
async fn migrates_pre_target_execution_jobs_before_creating_target_index() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let legacy = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE execution_jobs (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            activation_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            initiating_principal_id TEXT,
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
            result_event_id TEXT,
            result_refs_json TEXT NOT NULL DEFAULT '[]',
            error TEXT,
            exit_code INTEGER,
            created_at TEXT NOT NULL,
            started_at TEXT,
            updated_at TEXT NOT NULL,
            finished_at TEXT,
            UNIQUE(activation_id, tool_call_id)
        )"#,
    )
    .execute(&legacy)
    .await
    .unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO execution_jobs
           (id, revision, activation_id, thread_id, agent_id, context_id,
            session_id, tool_call_id, tool_name, request_json, status,
            retry_safety, result_refs_json, created_at, updated_at)
           VALUES ('legacy-job', 4, 'legacy-activation', 'legacy-thread',
                   'legacy-agent', 'legacy-context', 'legacy-session',
                   'legacy-call', 'read', '{}', 'succeeded', 'idempotent',
                   '[]', ?, ?)"#,
    )
    .bind(&now)
    .bind(&now)
    .execute(&legacy)
    .await
    .unwrap();
    legacy.close().await;

    let migrated = SqliteStore::new(path).await.unwrap();
    let target_id = sqlx::query_scalar::<_, String>(
        "SELECT target_id FROM execution_jobs WHERE id = 'legacy-job'",
    )
    .fetch_one(&migrated.pool)
    .await
    .unwrap();
    assert_eq!(
        target_id,
        crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
    );
    let target_index = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_execution_jobs_target_status'",
    )
    .fetch_one(&migrated.pool)
    .await
    .unwrap();
    assert_eq!(target_index, 1);
    let migration_record =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?")
            .bind(EXECUTION_TARGET_MIGRATION)
            .fetch_one(&migrated.pool)
            .await
            .unwrap();
    assert_eq!(migration_record, 1);
}

#[tokio::test]
async fn migrates_legacy_schedule_schema_without_losing_rows_or_dependencies() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let legacy = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE agents (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
            root_context_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )"#,
    )
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE cognitive_contexts (
            id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL,
            status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            seed_context_id TEXT, seed_context_version INTEGER, seed_snapshot_hash TEXT,
            seed_projection TEXT, requested_hard_token_limit INTEGER,
            token_budget_revision INTEGER NOT NULL DEFAULT 0
        )"#,
    )
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE sessions (
            id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, context_id TEXT NOT NULL,
            parent_session_id TEXT, title TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            last_activity_at TEXT NOT NULL
        )"#,
    )
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE work_threads (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            agent_id TEXT NOT NULL, context_id TEXT NOT NULL,
            session_id TEXT NOT NULL, root_turn_id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL CHECK(kind IN ('dialogue', 'work', 'objective', 'delegation', 'delivery')),
            status TEXT NOT NULL CHECK(status IN ('active', 'completed', 'failed', 'cancelled')),
            executor_kind TEXT NOT NULL, executor_id TEXT, result_text TEXT,
            result_event_id TEXT,
            delivery_status TEXT NOT NULL DEFAULT 'none' CHECK(delivery_status IN ('none', 'pending', 'deferred', 'delivered')),
            delivery_event_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE scheduled_intents (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            thread_id TEXT NOT NULL, source_turn_id TEXT NOT NULL,
            intent TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'dispatched', 'completed', 'cancelled')),
            not_before TEXT,
            interval_seconds INTEGER CHECK(interval_seconds IS NULL OR interval_seconds > 0),
            dependency_thread_ids_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            FOREIGN KEY(thread_id) REFERENCES work_threads(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE scheduled_intent_dependencies (
            scheduled_intent_id TEXT NOT NULL,
            dependency_thread_id TEXT NOT NULL,
            PRIMARY KEY(scheduled_intent_id, dependency_thread_id),
            FOREIGN KEY(scheduled_intent_id) REFERENCES scheduled_intents(id) ON DELETE CASCADE,
            FOREIGN KEY(dependency_thread_id) REFERENCES work_threads(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&legacy)
    .await
    .unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        "INSERT INTO agents (id, title, status, root_context_id, created_at, updated_at) VALUES ('legacy-agent', 'legacy-agent', 'active', 'legacy-context', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES ('legacy-context', 'legacy-agent', 'legacy', 'active', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO sessions (id, agent_id, context_id, title, status, created_at, updated_at, last_activity_at) VALUES ('legacy-session', 'legacy-agent', 'legacy-context', 'legacy', 'active', ?, ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&legacy)
    .await
    .unwrap();
    for (id, root) in [
        ("legacy-target", "legacy-target-root"),
        ("legacy-dependency", "legacy-dependency-root"),
    ] {
        sqlx::query(
            "INSERT INTO work_threads (id, revision, agent_id, context_id, session_id, root_turn_id, kind, status, executor_kind, delivery_status, created_at, updated_at) VALUES (?, 7, 'legacy-agent', 'legacy-context', 'legacy-session', ?, 'work', 'active', 'self', 'none', ?, ?)",
        )
        .bind(id)
        .bind(root)
        .bind(&now)
        .bind(&now)
        .execute(&legacy)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO scheduled_intents (id, revision, thread_id, source_turn_id, intent, status, not_before, interval_seconds, dependency_thread_ids_json, created_at, updated_at) VALUES ('legacy-schedule', 11, 'legacy-target', 'legacy-source', 'legacy intent', 'queued', ?, 90, '[\"legacy-dependency\"]', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&legacy)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO scheduled_intent_dependencies (scheduled_intent_id, dependency_thread_id) VALUES ('legacy-schedule', 'legacy-dependency')",
    )
    .execute(&legacy)
    .await
    .unwrap();
    legacy.close().await;

    let migrated = SqliteStore::new(path).await.unwrap();
    let schedule = migrated
        .get_schedule("legacy-schedule")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(schedule.revision, 11);
    assert_eq!(schedule.status, ScheduleStatus::Queued);
    assert_eq!(schedule.interval_seconds, Some(90));
    assert_eq!(
        schedule.dependency_thread_ids,
        vec!["legacy-dependency".to_string()]
    );
    let reverse_index = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM schedule_dependencies WHERE schedule_id = 'legacy-schedule' AND dependency_thread_id = 'legacy-dependency'",
    )
    .fetch_one(&migrated.pool)
    .await
    .unwrap();
    assert_eq!(reverse_index, 1);
    let dependency_columns = sqlx::query("PRAGMA table_info(schedule_dependencies)")
        .fetch_all(&migrated.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    assert!(dependency_columns.contains("schedule_id"));
    assert!(!dependency_columns.contains("scheduled_intent_id"));
    let migrated_thread = migrated.get_thread("legacy-target").await.unwrap().unwrap();
    assert_eq!(migrated_thread.kind, ThreadKind::Execution);
    assert_eq!(migrated_thread.lifecycle, ThreadLifecycle::Open);
    let raw_thread = sqlx::query("SELECT kind, status FROM threads WHERE id = 'legacy-target'")
        .fetch_one(&migrated.pool)
        .await
        .unwrap();
    assert_eq!(raw_thread.get::<String, _>("kind"), "execution");
    assert_eq!(raw_thread.get::<String, _>("status"), "open");
    let foreign_key_errors = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&migrated.pool)
        .await
        .unwrap();
    assert!(foreign_key_errors.is_empty());
    let table_sql = sqlx::query_scalar::<_, String>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedules'",
    )
    .fetch_one(&migrated.pool)
    .await
    .unwrap();
    assert!(table_sql.contains("'paused'"));
}
#[tokio::test]
async fn execution_job_approval_and_request_event_are_created_atomically_and_replayable() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    let job = seed_execution_job_input(
        &store,
        "approval-atomic-create",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let approval = new_approval_request_for_job(&job.id, ApprovalStatus::PendingHuman);
    let event = approval_request_event(&job, &approval);

    let (created_job, created_approval) = match store
        .ensure_execution_job_with_approval(job.clone(), approval.clone(), &event)
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Created { job, approval } => (job, approval),
        other => panic!("unexpected atomic ensure result: {other:?}"),
    };
    assert_eq!(created_job.status, ExecutionJobStatus::WaitingApproval);
    assert_eq!(created_approval.status, ApprovalStatus::PendingHuman);
    assert_eq!(created_job.revision, 1);
    assert_eq!(created_approval.revision, 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM events WHERE id = ?")
            .bind(&event.id)
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1
    );
    assert!(matches!(
        store
            .ensure_execution_job_with_approval(job, approval.clone(), &event)
            .await
            .unwrap(),
        ExecutionApprovalMutation::Existing { job, approval: replayed }
            if job == created_job && replayed == created_approval
    ));

    store.pool.close().await;
    drop(store);
    let restarted = SqliteStore::new(&path).await.unwrap();
    assert_eq!(
        restarted.get_execution_job(&created_job.id).await.unwrap(),
        Some(created_job)
    );
    assert_eq!(
        restarted.get_approval(&approval.id).await.unwrap(),
        Some(created_approval)
    );
}

#[tokio::test]
async fn malformed_or_conflicting_approval_event_rolls_back_job_and_approval() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let job = seed_execution_job_input(
        &store,
        "approval-event-rollback",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let approval = new_approval_request_for_job(&job.id, ApprovalStatus::PendingAuto);
    let mut malformed = approval_request_event(&job, &approval);
    malformed
        .payload
        .insert("session_id".to_string(), serde_json::json!("wrong-session"));
    assert!(store
        .ensure_execution_job_with_approval(job.clone(), approval.clone(), &malformed)
        .await
        .is_err());
    assert!(store.get_execution_job(&job.id).await.unwrap().is_none());
    assert!(store.get_approval(&approval.id).await.unwrap().is_none());

    let event = approval_request_event(&job, &approval);
    let mut conflicting_event = event.clone();
    conflicting_event.actor = "Different-Actor".to_string();
    store.append(conflicting_event).await.unwrap();
    assert!(store
        .ensure_execution_job_with_approval(job.clone(), approval.clone(), &event)
        .await
        .is_err());
    assert!(store.get_execution_job(&job.id).await.unwrap().is_none());
    assert!(store.get_approval(&approval.id).await.unwrap().is_none());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM events WHERE id = ?")
            .bind(&event.id)
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn allowed_grant_is_atomically_consumed_with_job_claim_and_exact_retry() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    let job = seed_execution_job_input(
        &store,
        "approval-grant-claim",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let approval = new_approval_request_for_job(&job.id, ApprovalStatus::PendingAuto);
    let event = approval_request_event(&job, &approval);
    let (waiting_job, pending) = match store
        .ensure_execution_job_with_approval(job, approval, &event)
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Created { job, approval } => (job, approval),
        other => panic!("unexpected atomic ensure result: {other:?}"),
    };
    let allowed = match store
        .commit_approval_decision(
            &pending.id,
            pending.revision,
            ApprovalResolution::Allow {
                rationale: "能力边界准确".to_string(),
                risk_tags: vec!["network".to_string()],
            },
        )
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected allow result: {other:?}"),
    };
    store.pool.close().await;
    drop(store);

    let restarted = SqliteStore::new(&path).await.unwrap();
    let lease = Utc::now() + chrono::Duration::minutes(2);
    let (running, consumed) = match restarted
        .claim_execution_job_with_grant(
            &waiting_job.id,
            waiting_job.revision,
            &allowed.id,
            allowed.revision,
            "worker-a",
            "claim-a",
            lease,
        )
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Updated { job, approval } => (job, approval),
        other => panic!("unexpected grant claim result: {other:?}"),
    };
    assert_eq!(running.status, ExecutionJobStatus::Running);
    assert_eq!(running.revision, waiting_job.revision + 1);
    assert_eq!(running.approval_ref, consumed.grant_id);
    assert_eq!(consumed.revision, allowed.revision + 1);
    assert!(consumed.grant_consumed_at.is_some());
    assert_eq!(consumed.consumed_by_claim_token.as_deref(), Some("claim-a"));
    assert!(matches!(
        restarted
            .claim_execution_job_with_grant(
                &waiting_job.id,
                waiting_job.revision,
                &allowed.id,
                allowed.revision,
                "worker-a",
                "claim-a",
                lease,
            )
            .await
            .unwrap(),
        ExecutionApprovalMutation::Existing { job, approval }
            if job == running && approval == consumed
    ));
    let decision_replay = restarted
        .commit_approval_decision(
            &allowed.id,
            allowed.revision,
            ApprovalResolution::Allow {
                rationale: "能力边界准确".to_string(),
                risk_tags: vec!["network".to_string()],
            },
        )
        .await
        .unwrap();
    assert!(matches!(
        decision_replay.mutation,
        ApprovalMutation::Existing(record) if record == consumed
    ));
    assert!(
        !decision_replay.event_created,
        "grant consumption advances Approval revision but must not create another decision Event"
    );
}

#[tokio::test]
async fn stale_revision_never_consumes_grant_and_competing_claim_is_fenced() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let job = seed_execution_job_input(
        &store,
        "approval-grant-fence",
        true,
        ExecutionRetrySafety::ReconcileRequired,
    )
    .await;
    let approval = new_approval_request_for_job(&job.id, ApprovalStatus::PendingHuman);
    let event = approval_request_event(&job, &approval);
    let (waiting, pending) = match store
        .ensure_execution_job_with_approval(job, approval, &event)
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Created { job, approval } => (job, approval),
        other => panic!("unexpected ensure result: {other:?}"),
    };
    let allowed = match store
        .commit_approval_decision(
            &pending.id,
            pending.revision,
            ApprovalResolution::Allow {
                rationale: "人工批准".to_string(),
                risk_tags: vec![],
            },
        )
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected allow result: {other:?}"),
    };
    let lease = Utc::now() + chrono::Duration::minutes(1);
    assert!(matches!(
        store
            .claim_execution_job_with_grant(
                &waiting.id,
                waiting.revision + 1,
                &allowed.id,
                allowed.revision,
                "worker-a",
                "claim-a",
                lease,
            )
            .await
            .unwrap(),
        ExecutionApprovalMutation::Conflict { .. }
    ));
    let unchanged = store.get_approval(&allowed.id).await.unwrap().unwrap();
    assert!(unchanged.grant_consumed_at.is_none());
    assert_eq!(unchanged.revision, allowed.revision);

    let claimed = match store
        .claim_execution_job_with_grant(
            &waiting.id,
            waiting.revision,
            &allowed.id,
            allowed.revision,
            "worker-a",
            "claim-a",
            lease,
        )
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Updated { job, approval } => (job, approval),
        other => panic!("unexpected claim result: {other:?}"),
    };
    assert!(matches!(
        store
            .claim_execution_job_with_grant(
                &waiting.id,
                claimed.0.revision,
                &allowed.id,
                claimed.1.revision,
                "worker-b",
                "claim-b",
                lease,
            )
            .await
            .unwrap(),
        ExecutionApprovalMutation::Rejected { .. } | ExecutionApprovalMutation::Conflict { .. }
    ));
    assert_eq!(
        store
            .get_approval(&allowed.id)
            .await
            .unwrap()
            .unwrap()
            .consumed_by_claim_token
            .as_deref(),
        Some("claim-a")
    );
}

#[tokio::test]
async fn pending_denied_or_wrong_job_grant_cannot_claim_execution_job() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let first_job = seed_execution_job_input(
        &store,
        "approval-grant-owner-a",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let first_approval = new_approval_request_for_job(&first_job.id, ApprovalStatus::PendingHuman);
    let first_event = approval_request_event(&first_job, &first_approval);
    let (first_waiting, first_pending) = match store
        .ensure_execution_job_with_approval(first_job, first_approval, &first_event)
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Created { job, approval } => (job, approval),
        other => panic!("unexpected first ensure: {other:?}"),
    };
    let lease = Utc::now() + chrono::Duration::minutes(1);
    assert!(matches!(
        store
            .claim_execution_job_with_grant(
                &first_waiting.id,
                first_waiting.revision,
                &first_pending.id,
                first_pending.revision,
                "worker-a",
                "claim-pending",
                lease,
            )
            .await
            .unwrap(),
        ExecutionApprovalMutation::Rejected { .. }
    ));

    let second_job = seed_execution_job_input(
        &store,
        "approval-grant-owner-b",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let second_approval = new_approval_request_for_job(&second_job.id, ApprovalStatus::PendingAuto);
    let second_event = approval_request_event(&second_job, &second_approval);
    let (_second_waiting, second_pending) = match store
        .ensure_execution_job_with_approval(second_job, second_approval, &second_event)
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Created { job, approval } => (job, approval),
        other => panic!("unexpected second ensure: {other:?}"),
    };
    let second_allowed = match store
        .commit_approval_decision(
            &second_pending.id,
            second_pending.revision,
            ApprovalResolution::Allow {
                rationale: "只允许第二个 Job".to_string(),
                risk_tags: vec![],
            },
        )
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected second allow: {other:?}"),
    };
    assert!(matches!(
        store
            .claim_execution_job_with_grant(
                &first_waiting.id,
                first_waiting.revision,
                &second_allowed.id,
                second_allowed.revision,
                "worker-a",
                "claim-wrong-owner",
                lease,
            )
            .await
            .unwrap(),
        ExecutionApprovalMutation::Rejected { .. }
    ));
    assert!(store
        .get_approval(&second_allowed.id)
        .await
        .unwrap()
        .unwrap()
        .grant_consumed_at
        .is_none());

    let denied = match store
        .commit_approval_decision(
            &first_pending.id,
            first_pending.revision,
            ApprovalResolution::Deny {
                rationale: "拒绝第一个 Job".to_string(),
                risk_tags: vec![],
            },
        )
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected deny: {other:?}"),
    };
    assert!(matches!(
        store
            .claim_execution_job_with_grant(
                &first_waiting.id,
                first_waiting.revision,
                &denied.id,
                denied.revision,
                "worker-a",
                "claim-denied",
                lease,
            )
            .await
            .unwrap(),
        ExecutionApprovalMutation::Rejected { .. }
    ));
}

#[tokio::test]
async fn approval_request_is_durable_and_exact_replay_is_fenced() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    let job = seed_execution_job(
        &store,
        "approval-durable",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let request = new_approval_request(&job, ApprovalStatus::PendingHuman);
    let created = match store
        .ensure_approval_request(request.clone())
        .await
        .unwrap()
    {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    assert_eq!(created.revision, 1);
    assert_eq!(created.status, ApprovalStatus::PendingHuman);
    let mut forged = request.clone();
    forged.id = "approval_forged".to_string();
    assert!(store.ensure_approval_request(forged).await.is_err());
    assert_eq!(
        store
            .ensure_approval_request(request.clone())
            .await
            .unwrap(),
        ApprovalMutation::Existing(created.clone())
    );

    let mut conflicting = request.clone();
    conflicting.justification = "不同说明不能伪装成精确重放".to_string();
    assert!(matches!(
        store.ensure_approval_request(conflicting).await.unwrap(),
        ApprovalMutation::Conflict { .. }
    ));
    let pending = store
        .list_approvals(ApprovalFilter {
            pending_only: true,
            ..ApprovalFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(pending, vec![created.clone()]);

    store.pool.close().await;
    drop(store);
    let restarted = SqliteStore::new(&path).await.unwrap();
    assert_eq!(
        restarted.get_approval(&request.id).await.unwrap(),
        Some(created)
    );
    assert_eq!(
        restarted
            .list_approvals(ApprovalFilter {
                status: Some(ApprovalStatus::PendingHuman),
                ..ApprovalFilter::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn automatic_approval_failure_is_durably_escalated_once_for_human_review() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let job = seed_execution_job(
        &store,
        "approval-auto-escalation",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let request = new_approval_request(&job, ApprovalStatus::PendingAuto);
    let pending = match store.ensure_approval_request(request).await.unwrap() {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    let reason = "automatic reviewer route is rate limited";
    let escalated = store
        .commit_approval_escalation_to_human(&pending.id, pending.revision, reason)
        .await
        .unwrap();
    let record = match escalated.mutation {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected escalation: {other:?}"),
    };
    assert_eq!(record.status, ApprovalStatus::PendingHuman);
    assert_eq!(record.revision, 2);
    assert_eq!(record.last_error.as_deref(), Some(reason));
    assert!(escalated.event_created);
    assert_eq!(
        escalated.event.as_ref().map(|event| event.topic.as_str()),
        Some("runtime/approval_escalated")
    );
    let event = escalated.event.as_ref().unwrap();
    assert_eq!(
        event.payload["root_turn_id"],
        "job-root-approval-auto-escalation"
    );
    assert_eq!(event.payload["status"], "pending_human");

    let replay = store
        .commit_approval_escalation_to_human(&pending.id, pending.revision, "different retry")
        .await
        .unwrap();
    assert!(matches!(
        replay.mutation,
        ApprovalMutation::Existing(existing) if existing == record
    ));
    assert!(!replay.event_created);
    let replayed = replay.event.unwrap();
    assert_eq!(replayed.timestamp, event.timestamp);
    assert_eq!(replayed.payload, event.payload);
    let events = store
        .query(QueryFilter {
            event_id: Some(format!("approval_escalated_{}_pending_human", pending.id)),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);

    // Replaying PendingAuto against already-escalated PendingHuman must return Existing(PendingHuman), not Conflict.
    let replay_auto = new_approval_request(&job, ApprovalStatus::PendingAuto);
    assert!(matches!(
        store.ensure_approval_request(replay_auto).await.unwrap(),
        ApprovalMutation::Existing(existing) if existing.status == ApprovalStatus::PendingHuman
    ));

    // The reverse direction (PendingHuman replay against un-escalated PendingAuto) must still Conflict.
    let auto_job = seed_execution_job(
        &store,
        "approval-auto-only",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let auto_req = new_approval_request(&auto_job, ApprovalStatus::PendingAuto);
    assert!(matches!(
        store.ensure_approval_request(auto_req).await.unwrap(),
        ApprovalMutation::Created(_)
    ));
    let mismatched_human = new_approval_request(&auto_job, ApprovalStatus::PendingHuman);
    assert!(matches!(
        store
            .ensure_approval_request(mismatched_human)
            .await
            .unwrap(),
        ApprovalMutation::Conflict { .. }
    ));
}

#[tokio::test]
async fn approval_allow_and_deny_decisions_are_revision_fenced_and_idempotent() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let allow_job = seed_execution_job(
        &store,
        "approval-allow",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let allow_request = new_approval_request(&allow_job, ApprovalStatus::PendingAuto);
    let pending = match store
        .ensure_approval_request(allow_request.clone())
        .await
        .unwrap()
    {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    let allow = ApprovalResolution::Allow {
        rationale: "范围准确且与用户任务直接相关".to_string(),
        risk_tags: vec!["network".to_string()],
    };
    let allowed = match store
        .commit_approval_decision(&pending.id, pending.revision, allow.clone())
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected allow decision: {other:?}"),
    };
    assert_eq!(allowed.status, ApprovalStatus::Allowed);
    assert_eq!(allowed.revision, 2);
    assert!(allowed.grant_id.is_some());
    assert!(matches!(
        store
            .commit_approval_decision(&pending.id, pending.revision, allow)
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::Existing(record) if record == allowed
    ));
    assert!(matches!(
        store
            .commit_approval_decision(
                &pending.id,
                allowed.revision,
                ApprovalResolution::Deny {
                    rationale: "opposite replay".to_string(),
                    risk_tags: vec![],
                },
            )
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::Rejected { .. }
    ));

    let deny_job = seed_execution_job(
        &store,
        "approval-deny",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let deny_request = new_approval_request(&deny_job, ApprovalStatus::PendingHuman);
    let pending = match store.ensure_approval_request(deny_request).await.unwrap() {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    let deny = ApprovalResolution::Deny {
        rationale: "用户拒绝本次越界访问".to_string(),
        risk_tags: vec!["human-denied".to_string()],
    };
    assert!(matches!(
        store
            .commit_approval_decision(&pending.id, pending.revision + 1, deny.clone())
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::Conflict { .. }
    ));
    let denied = match store
        .commit_approval_decision(&pending.id, pending.revision, deny.clone())
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected deny decision: {other:?}"),
    };
    assert_eq!(denied.status, ApprovalStatus::Denied);
    assert!(denied.grant_id.is_none());
    assert!(matches!(
        store
            .commit_approval_decision(&pending.id, pending.revision, deny)
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::Existing(record) if record == denied
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn approval_exact_replay_waits_for_writer_instead_of_failing_snapshot_upgrade() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_path_buf();
    let store = Arc::new(
        SqliteStore::new(path.to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let job = seed_execution_job(
        store.as_ref(),
        "approval-replay-writer-contention",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let pending = match store
        .ensure_approval_request(new_approval_request(&job, ApprovalStatus::PendingHuman))
        .await
        .unwrap()
    {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    let resolution = ApprovalResolution::Allow {
        rationale: "human approved while Activation was waiting".to_string(),
        risk_tags: vec!["human-approved".to_string()],
    };
    let allowed = match store
        .commit_approval_decision(&pending.id, pending.revision, resolution.clone())
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected approval decision: {other:?}"),
    };

    // Model the projection writer which starts immediately after the HTTP
    // decision is persisted. The waiting Activation concurrently replays
    // the same decision. A deferred replay transaction reads the allowed
    // row and then fails its INSERT OR IGNORE snapshot upgrade; an
    // immediate transaction waits before taking that stale read snapshot.
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5));
    let mut writer = SqliteConnection::connect_with(&options).await.unwrap();
    writer.execute("BEGIN IMMEDIATE").await.unwrap();

    let replay_store = Arc::clone(&store);
    let approval_id = pending.id.clone();
    let mut replay = tokio::spawn(async move {
        replay_store
            .commit_approval_decision(&approval_id, pending.revision, resolution)
            .await
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(150), &mut replay)
            .await
            .is_err(),
        "the exact replay must retain its intent while another writer owns SQLite"
    );
    writer.execute("COMMIT").await.unwrap();

    let replayed = tokio::time::timeout(Duration::from_secs(2), replay)
        .await
        .expect("the replay must resume after the writer commits")
        .unwrap()
        .unwrap();
    assert!(!replayed.event_created);
    assert!(matches!(
        replayed.mutation,
        ApprovalMutation::Existing(record) if record == allowed
    ));
}

#[tokio::test]
async fn capability_lease_scope_migration_backfills_the_owning_session_before_indexing() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_path_buf();
    let store = SqliteStore::new(path.to_string_lossy().as_ref())
        .await
        .unwrap();
    let job = seed_execution_job(
        &store,
        "capability-lease-scope-migration",
        false,
        ExecutionRetrySafety::Idempotent,
    )
    .await;
    let lease = NewCapabilityLease {
        id: "legacy-capability-lease".to_string(),
        principal_id: "principal:legacy-lease".to_string(),
        agent_id: job.agent_id.clone(),
        scope: CapabilityLeaseScope::Thread,
        session_id: job.session_id.clone(),
        thread_id: job.thread_id.clone(),
        scope_id: job.thread_id.clone(),
        target_id: job.target_id.clone(),
        capabilities: vec!["exec".to_string()],
        requested: serde_json::json!({
            "network": false,
            "read_roots": ["/tmp/legacy-lease"],
            "write_roots": [],
            "secret_env": []
        }),
        policy_digest: "policy:legacy-lease".to_string(),
        issued_by_approval_id: None,
        expires_at: Utc::now() + chrono::Duration::hours(1),
    };
    store.ensure_capability_lease(lease.clone()).await.unwrap();
    sqlx::raw_sql(
        r#"
        ALTER TABLE capability_leases RENAME TO capability_leases_with_scope;
        CREATE TABLE capability_leases (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            principal_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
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
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(target_id) REFERENCES execution_targets(id),
            FOREIGN KEY(issued_by_approval_id) REFERENCES approval_requests(id)
        );
        INSERT INTO capability_leases
            (id, revision, principal_id, agent_id, thread_id, target_id,
             capabilities_json, requested_json, policy_digest, status,
             issued_by_approval_id, issued_at, expires_at, updated_at,
             revoked_at, revoke_reason)
        SELECT id, revision, principal_id, agent_id, thread_id, target_id,
               capabilities_json, requested_json, policy_digest, status,
               issued_by_approval_id, issued_at, expires_at, updated_at,
               revoked_at, revoke_reason
        FROM capability_leases_with_scope;
        DROP TABLE capability_leases_with_scope;
        "#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    drop(store);

    let migrated = SqliteStore::new(path.to_string_lossy().as_ref())
        .await
        .expect("legacy Capability Lease schema must migrate before session index creation");
    let migrated_lease = migrated
        .get_capability_lease(&lease.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(migrated_lease.scope, CapabilityLeaseScope::Thread);
    assert_eq!(migrated_lease.session_id, job.session_id);
    assert_eq!(migrated_lease.scope_id, job.thread_id);
    let columns = sqlx::query("PRAGMA table_info(capability_leases)")
        .fetch_all(&migrated.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    assert!(columns.contains("scope"));
    assert!(columns.contains("session_id"));
    let scope_index = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_capability_leases_scope'",
    )
    .fetch_one(&migrated.pool)
    .await
    .unwrap();
    assert_eq!(scope_index, 1);
    let approval_index = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_capability_leases_approval'",
    )
    .fetch_one(&migrated.pool)
    .await
    .unwrap();
    assert_eq!(approval_index, 1);
}

#[tokio::test]
async fn approval_decision_event_is_atomic_and_exact_replay_repairs_legacy_gap() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();

    // Simulate data written by an older Runtime which committed the
    // authority transition but crashed before appending its audit Event.
    let legacy_job = seed_execution_job(
        &store,
        "approval-legacy-decision-gap",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let pending = match store
        .ensure_approval_request(new_approval_request(
            &legacy_job,
            ApprovalStatus::PendingAuto,
        ))
        .await
        .unwrap()
    {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    let rationale = "legacy authority already allowed";
    let risk_tags = vec!["legacy-repair".to_string()];
    let grant_id =
        stable_grant_id(&pending.id, &pending.request_digest, &pending.policy_digest).unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        "UPDATE approval_requests SET revision = 2, status = 'allowed', rationale = ?, risk_tags_json = ?, grant_id = ?, updated_at = ?, decided_at = ? WHERE id = ?",
    )
    .bind(rationale)
    .bind(serde_json::to_string(&risk_tags).unwrap())
    .bind(grant_id)
    .bind(&now)
    .bind(&now)
    .bind(&pending.id)
    .execute(&store.pool)
    .await
    .unwrap();

    let repaired = store
        .commit_approval_decision(
            &pending.id,
            pending.revision,
            ApprovalResolution::Allow {
                rationale: rationale.to_string(),
                risk_tags: risk_tags.clone(),
            },
        )
        .await
        .unwrap();
    let repaired_record = match repaired.mutation {
        ApprovalMutation::Existing(record) => record,
        other => panic!("unexpected legacy repair result: {other:?}"),
    };
    assert!(repaired.event_created);
    let repaired_event = repaired.event.as_ref().expect("repaired audit event");
    assert_eq!(
        repaired_event
            .payload
            .get("context_id")
            .and_then(JsonValue::as_str),
        Some(legacy_job.context_id.as_str())
    );
    assert_eq!(
        repaired_event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str),
        Some(legacy_job.session_id.as_str())
    );
    assert_eq!(
        repaired_event
            .payload
            .get("correlation_id")
            .and_then(JsonValue::as_str),
        Some(pending.id.as_str())
    );
    assert_eq!(repaired_record.revision, 2);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM events WHERE id = ?")
            .bind(format!(
                "approval_decided_{}_{}",
                pending.id,
                repaired_record.status.as_str()
            ))
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1
    );
    let replay = store
        .commit_approval_decision(
            &pending.id,
            pending.revision,
            ApprovalResolution::Allow {
                rationale: rationale.to_string(),
                risk_tags,
            },
        )
        .await
        .unwrap();
    assert!(!replay.event_created);
    assert!(matches!(replay.mutation, ApprovalMutation::Existing(_)));

    // A conflicting immutable Event must abort the whole authority
    // transition, proving the state and audit fact share one transaction.
    let rollback_job = seed_execution_job(
        &store,
        "approval-decision-event-rollback",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let rollback_pending = match store
        .ensure_approval_request(new_approval_request(
            &rollback_job,
            ApprovalStatus::PendingHuman,
        ))
        .await
        .unwrap()
    {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected rollback approval creation: {other:?}"),
    };
    let mut conflicting_record = rollback_pending.clone();
    conflicting_record.revision += 1;
    conflicting_record.status = ApprovalStatus::Denied;
    conflicting_record.rationale = Some("denied atomically".to_string());
    conflicting_record.risk_tags = vec!["conflict".to_string()];
    conflicting_record.updated_at = Utc::now();
    conflicting_record.decided_at = Some(conflicting_record.updated_at);
    let mut conflicting_event = approval_decision_event(&conflicting_record, &rollback_job);
    conflicting_event.actor = "Conflicting-Authority".to_string();
    store.append(conflicting_event).await.unwrap();

    assert!(store
        .commit_approval_decision(
            &rollback_pending.id,
            rollback_pending.revision,
            ApprovalResolution::Deny {
                rationale: "denied atomically".to_string(),
                risk_tags: vec!["conflict".to_string()],
            },
        )
        .await
        .is_err());
    assert_eq!(
        store
            .get_approval(&rollback_pending.id)
            .await
            .unwrap()
            .unwrap(),
        rollback_pending
    );
}

#[tokio::test]
async fn pending_or_unconsumed_allowed_approval_can_be_cancelled() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();

    let pending_job = seed_execution_job(
        &store,
        "approval-cancel-pending",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let pending = match store
        .ensure_approval_request(new_approval_request(
            &pending_job,
            ApprovalStatus::PendingHuman,
        ))
        .await
        .unwrap()
    {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    let cancelled = match store
        .commit_approval_cancellation(&pending.id, pending.revision, "用户取消了对应任务")
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected approval cancellation: {other:?}"),
    };
    assert_eq!(cancelled.status, ApprovalStatus::Cancelled);
    assert!(cancelled.cancelled_at.is_some());
    assert!(matches!(
        store
            .commit_approval_cancellation(&pending.id, pending.revision, "用户取消了对应任务")
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::Existing(record) if record == cancelled
    ));

    let allowed_job = seed_execution_job(
        &store,
        "approval-cancel-allowed",
        true,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let allowed_pending = match store
        .ensure_approval_request(new_approval_request(
            &allowed_job,
            ApprovalStatus::PendingAuto,
        ))
        .await
        .unwrap()
    {
        ApprovalMutation::Created(record) => record,
        other => panic!("unexpected approval creation: {other:?}"),
    };
    let allowed = match store
        .commit_approval_decision(
            &allowed_pending.id,
            allowed_pending.revision,
            ApprovalResolution::Allow {
                rationale: "允许一次".to_string(),
                risk_tags: vec![],
            },
        )
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected allow decision: {other:?}"),
    };
    let cancelled = match store
        .commit_approval_cancellation(&allowed.id, allowed.revision, "执行前撤销")
        .await
        .unwrap()
        .mutation
    {
        ApprovalMutation::Updated(record) => record,
        other => panic!("unexpected allowed cancellation: {other:?}"),
    };
    assert_eq!(cancelled.status, ApprovalStatus::Cancelled);
    assert!(cancelled.grant_id.is_none());
    let cancellation_event_id = format!(
        "approval_decided_{}_{}",
        cancelled.id,
        ApprovalStatus::Cancelled.as_str()
    );
    let cancellation_event = store
        .query(QueryFilter {
            event_id: Some(cancellation_event_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .find(|event| event.id == cancellation_event_id)
        .expect("cancellation audit Event must be durable");
    assert_eq!(
        cancellation_event.payload["rationale"],
        serde_json::json!("执行前撤销")
    );
    assert_eq!(
        cancellation_event.payload["cancel_reason"],
        serde_json::json!("执行前撤销")
    );
    assert_eq!(
        cancellation_event.payload["risk_tags"],
        serde_json::json!([])
    );
    assert_eq!(
        cancellation_event.timestamp,
        cancelled.cancelled_at.unwrap()
    );
}

#[tokio::test]
async fn execution_job_claim_heartbeat_cancel_and_terminal_are_fenced() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let created = seed_execution_job(
        &store,
        "fenced",
        true,
        ExecutionRetrySafety::ReconcileRequired,
    )
    .await;
    assert_eq!(created.status, ExecutionJobStatus::WaitingApproval);
    assert_eq!(created.revision, 1);

    let lease = Utc::now() + chrono::Duration::minutes(1);
    assert!(matches!(
        store
            .claim_execution_job(&created.id, 1, "worker-a", "claim-a", lease, None)
            .await
            .unwrap(),
        ExecutionJobMutation::Rejected { .. }
    ));
    let claimed = match store
        .claim_execution_job(
            &created.id,
            1,
            "worker-a",
            "claim-a",
            lease,
            Some("approval:event-1"),
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected claim result: {other:?}"),
    };
    assert_eq!(claimed.status, ExecutionJobStatus::Running);
    assert_eq!(claimed.revision, 2);
    assert_eq!(claimed.approval_ref.as_deref(), Some("approval:event-1"));
    assert!(matches!(
        store
            .heartbeat_execution_job(
                &created.id,
                claimed.revision,
                "stale-claim",
                Utc::now() + chrono::Duration::minutes(2),
                None,
                None,
            )
            .await
            .unwrap(),
        ExecutionJobMutation::Rejected { .. }
    ));

    let effect_at = Utc::now();
    let heartbeat = match store
        .heartbeat_execution_job(
            &created.id,
            claimed.revision,
            "claim-a",
            Utc::now() + chrono::Duration::minutes(2),
            Some(effect_at),
            Some("artifact:progress"),
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected heartbeat result: {other:?}"),
    };
    assert_eq!(heartbeat.revision, 3);
    assert!(heartbeat.side_effect_started_at.is_some());
    assert_eq!(heartbeat.progress_ref.as_deref(), Some("artifact:progress"));

    let cancelling = match store
        .request_cancel_execution_job(&created.id, heartbeat.revision, Some("user stopped it"))
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected cancel request: {other:?}"),
    };
    assert_eq!(cancelling.status, ExecutionJobStatus::Running);
    assert!(cancelling.cancel_requested_at.is_some());
    assert!(matches!(
        store
            .finish_execution_job(
                &created.id,
                heartbeat.revision,
                Some("claim-a"),
                ExecutionJobTerminal {
                    status: ExecutionJobStatus::Succeeded,
                    result_event_id: None,
                    result_refs: vec![],
                    error: None,
                    exit_code: Some(0),
                },
            )
            .await
            .unwrap(),
        ExecutionJobMutation::Conflict { .. }
    ));
    assert!(matches!(
        store
            .finish_execution_job(
                &created.id,
                cancelling.revision,
                Some("claim-a"),
                ExecutionJobTerminal {
                    status: ExecutionJobStatus::Succeeded,
                    result_event_id: None,
                    result_refs: vec![],
                    error: None,
                    exit_code: Some(0),
                },
            )
            .await
            .unwrap(),
        ExecutionJobMutation::Rejected { .. }
    ));
    let cancelled = match store
        .finish_execution_job(
            &created.id,
            cancelling.revision,
            None,
            ExecutionJobTerminal {
                status: ExecutionJobStatus::Cancelled,
                result_event_id: Some("job-cancelled-event".to_string()),
                result_refs: vec![],
                error: None,
                exit_code: None,
            },
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected terminal result: {other:?}"),
    };
    assert_eq!(cancelled.status, ExecutionJobStatus::Cancelled);
    assert!(cancelled.finished_at.is_some());
    assert!(matches!(
        store
            .finish_execution_job(
                &created.id,
                cancelled.revision,
                None,
                ExecutionJobTerminal {
                    status: ExecutionJobStatus::Lost,
                    result_event_id: None,
                    result_refs: vec![],
                    error: None,
                    exit_code: None,
                },
            )
            .await
            .unwrap(),
        ExecutionJobMutation::Rejected { .. }
    ));
    assert!(
        sqlx::query("UPDATE execution_jobs SET status = 'running' WHERE id = ?")
            .bind(&created.id)
            .execute(&store.pool)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn execution_job_creation_is_causally_idempotent_and_results_are_durable() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();
    let created =
        seed_execution_job(&store, "durable", false, ExecutionRetrySafety::AtMostOnce).await;
    let duplicate = store
        .create_execution_job(NewExecutionJob {
            id: created.id.clone(),
            activation_id: created.activation_id.clone(),
            thread_id: created.thread_id.clone(),
            agent_id: created.agent_id.clone(),
            context_id: created.context_id.clone(),
            session_id: created.session_id.clone(),
            initiating_principal_id: None,
            target_id: created.target_id.clone(),
            tool_call_id: created.tool_call_id.clone(),
            tool_name: created.tool_name.clone(),
            request: created.request.clone(),
            retry_safety: created.retry_safety,
            requires_approval: false,
        })
        .await
        .unwrap();
    assert_eq!(duplicate, created);
    assert!(store
        .create_execution_job(NewExecutionJob {
            id: "different-id".to_string(),
            activation_id: created.activation_id.clone(),
            thread_id: created.thread_id.clone(),
            agent_id: created.agent_id.clone(),
            context_id: created.context_id.clone(),
            session_id: created.session_id.clone(),
            initiating_principal_id: None,
            target_id: created.target_id.clone(),
            tool_call_id: created.tool_call_id.clone(),
            tool_name: "read".to_string(),
            request: serde_json::json!({"path": "other"}),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        })
        .await
        .is_err());
    let listed = store
        .list_execution_jobs(ExecutionJobFilter {
            context_id: Some(created.context_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);

    let claimed = match store
        .claim_execution_job(
            &created.id,
            created.revision,
            "worker",
            "claim",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected claim: {other:?}"),
    };
    let succeeded = match store
        .finish_execution_job(
            &created.id,
            claimed.revision,
            Some("claim"),
            ExecutionJobTerminal {
                status: ExecutionJobStatus::Succeeded,
                result_event_id: Some("job-result-event".to_string()),
                result_refs: vec!["artifact:stdout".to_string()],
                error: None,
                exit_code: Some(0),
            },
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected completion: {other:?}"),
    };
    assert_eq!(succeeded.result_refs, vec!["artifact:stdout"]);
    assert_eq!(succeeded.exit_code, Some(0));
    let replayed = store
        .create_execution_job(NewExecutionJob {
            id: created.id.clone(),
            activation_id: created.activation_id.clone(),
            thread_id: created.thread_id.clone(),
            agent_id: created.agent_id.clone(),
            context_id: created.context_id.clone(),
            session_id: created.session_id.clone(),
            initiating_principal_id: None,
            target_id: created.target_id.clone(),
            tool_call_id: created.tool_call_id.clone(),
            tool_name: created.tool_name.clone(),
            request: created.request.clone(),
            retry_safety: created.retry_safety,
            requires_approval: false,
        })
        .await
        .unwrap();
    assert_eq!(replayed.status, ExecutionJobStatus::Succeeded);
    assert_eq!(replayed.revision, succeeded.revision);
    assert!(store
        .list_execution_jobs(ExecutionJobFilter {
            context_id: Some(created.context_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());

    store.pool.close().await;
    drop(store);
    let reopened = SqliteStore::new(path).await.unwrap();
    assert_eq!(
        reopened
            .get_execution_job(&created.id)
            .await
            .unwrap()
            .unwrap(),
        succeeded
    );
}

#[tokio::test]
async fn runtime_monitor_execution_jobs_are_context_bounded_and_nonterminal() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let selected = seed_execution_job(
        &store,
        "runtime-monitor-selected",
        false,
        ExecutionRetrySafety::Idempotent,
    )
    .await;
    let unrelated = seed_execution_job(
        &store,
        "runtime-monitor-unrelated",
        false,
        ExecutionRetrySafety::Idempotent,
    )
    .await;

    let projected = store
        .list_active_execution_jobs_for_contexts(std::slice::from_ref(&selected.context_id), 16)
        .await
        .unwrap();
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0].id, selected.id);
    assert_ne!(projected[0].id, unrelated.id);

    let claimed = match store
        .claim_execution_job(
            &selected.id,
            selected.revision,
            "runtime-monitor-worker",
            "runtime-monitor-claim",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected claim: {other:?}"),
    };
    let terminal = store
        .finish_execution_job(
            &claimed.id,
            claimed.revision,
            Some("runtime-monitor-claim"),
            ExecutionJobTerminal {
                status: ExecutionJobStatus::Succeeded,
                result_event_id: None,
                result_refs: Vec::new(),
                error: None,
                exit_code: Some(0),
            },
        )
        .await
        .unwrap();
    assert!(matches!(terminal, ExecutionJobMutation::Updated(_)));
    assert!(store
        .list_active_execution_jobs_for_contexts(&[selected.context_id], 16)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn execution_job_terminal_and_result_event_commit_atomically_before_batch_signal() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let created = seed_execution_job(
        &store,
        "atomic-result",
        false,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let claimed = match store
        .claim_execution_job(
            &created.id,
            created.revision,
            "worker",
            "claim-atomic",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected claim: {other:?}"),
    };
    let result_event = Event::new(
        "atomic-job-result".to_string(),
        "System-Executor".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::Map::from_iter([
            (
                "context_id".to_string(),
                serde_json::json!(created.context_id),
            ),
            (
                "session_id".to_string(),
                serde_json::json!(created.session_id),
            ),
            (
                "activation_id".to_string(),
                serde_json::json!(created.activation_id),
            ),
            (
                "thread_id".to_string(),
                serde_json::json!(created.thread_id),
            ),
            (
                "tool_call_id".to_string(),
                serde_json::json!(created.tool_call_id),
            ),
            (
                "tool_name".to_string(),
                serde_json::json!(created.tool_name),
            ),
            ("text".to_string(), serde_json::json!("ok")),
        ]),
    );
    let terminal = ExecutionJobTerminal {
        status: ExecutionJobStatus::Succeeded,
        result_event_id: Some(result_event.id.clone()),
        result_refs: Vec::new(),
        error: None,
        exit_code: Some(0),
    };

    let mut misrouted = result_event.clone();
    misrouted
        .payload
        .insert("thread_id".to_string(), serde_json::json!("another-thread"));
    assert!(store
        .finish_execution_job_with_event(
            &created.id,
            claimed.revision,
            Some("claim-atomic"),
            terminal.clone(),
            &misrouted,
            false,
        )
        .await
        .is_err());
    let after_rejection = store.get_execution_job(&created.id).await.unwrap().unwrap();
    assert_eq!(after_rejection.status, ExecutionJobStatus::Running);
    assert_eq!(after_rejection.revision, claimed.revision);
    assert!(store
        .query(QueryFilter {
            event_id: Some(result_event.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());

    let committed = match store
        .finish_execution_job_with_event(
            &created.id,
            claimed.revision,
            Some("claim-atomic"),
            terminal.clone(),
            &result_event,
            true,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected atomic completion: {other:?}"),
    };
    assert_eq!(committed.status, ExecutionJobStatus::Succeeded);
    assert_eq!(
        committed.result_event_id.as_deref(),
        Some(result_event.id.as_str())
    );
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(result_event.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    let signals = store
        .list_context_thread_signals(&created.context_id, Some(ThreadSignalStatus::Pending))
        .await
        .unwrap();
    assert_eq!(signals.len(), 1);
    assert_eq!(signals[0].thread_id, created.thread_id);
    assert_eq!(signals[0].thread_generation, 1);
    assert_eq!(signals[0].event_id, result_event.id);

    assert!(matches!(
        store
            .finish_execution_job_with_event(
                &created.id,
                claimed.revision,
                Some("claim-atomic"),
                terminal,
                &result_event,
                true,
            )
            .await
            .unwrap(),
        ExecutionJobMutation::Existing(_)
    ));
}

#[tokio::test]
async fn late_execution_result_closes_job_without_waking_terminal_thread() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let created = seed_execution_job(
        &store,
        "late-result-terminal-thread",
        false,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let claimed = match store
        .claim_execution_job(
            &created.id,
            created.revision,
            "late-worker",
            "late-claim",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected claim: {other:?}"),
    };
    sqlx::query("UPDATE threads SET status = 'failed' WHERE id = ?")
        .bind(&created.thread_id)
        .execute(&store.pool)
        .await
        .unwrap();
    let result_event = Event::new(
        "late-job-result".to_string(),
        "System-Executor".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::json!({
            "context_id": created.context_id,
            "session_id": created.session_id,
            "activation_id": created.activation_id,
            "thread_id": created.thread_id,
            "tool_call_id": created.tool_call_id,
            "tool_name": created.tool_name,
            "text": "late but authoritative"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let terminal = ExecutionJobTerminal {
        status: ExecutionJobStatus::Succeeded,
        result_event_id: Some(result_event.id.clone()),
        result_refs: Vec::new(),
        error: None,
        exit_code: Some(0),
    };

    let completed = store
        .finish_execution_job_with_event(
            &created.id,
            claimed.revision,
            Some("late-claim"),
            terminal.clone(),
            &result_event,
            true,
        )
        .await
        .unwrap();
    assert!(matches!(
        completed,
        ExecutionJobMutation::Updated(ref job)
            if job.status == ExecutionJobStatus::Succeeded
                && job.result_event_id.as_deref() == Some(result_event.id.as_str())
    ));
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(result_event.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(store
        .list_context_thread_signals(&created.context_id, None)
        .await
        .unwrap()
        .is_empty());
    assert!(matches!(
        store
            .finish_execution_job_with_event(
                &created.id,
                claimed.revision,
                Some("late-claim"),
                terminal,
                &result_event,
                true,
            )
            .await
            .unwrap(),
        ExecutionJobMutation::Existing(_)
    ));
}

#[tokio::test]
async fn execution_job_exact_replay_cannot_repair_missing_event_with_wrong_route() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let created = seed_execution_job(
        &store,
        "legacy-terminal-without-event",
        false,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let claimed = match store
        .claim_execution_job(
            &created.id,
            created.revision,
            "legacy-worker",
            "legacy-claim",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected claim: {other:?}"),
    };
    let event_id = "legacy-missing-result".to_string();
    let terminal = ExecutionJobTerminal {
        status: ExecutionJobStatus::Succeeded,
        result_event_id: Some(event_id.clone()),
        result_refs: Vec::new(),
        error: None,
        exit_code: Some(0),
    };
    let terminal_job = match store
        .finish_execution_job(
            &created.id,
            claimed.revision,
            Some("legacy-claim"),
            terminal.clone(),
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected legacy completion: {other:?}"),
    };
    let misrouted = Event::new(
        event_id.clone(),
        "System-Executor".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::Map::from_iter([
            (
                "context_id".to_string(),
                serde_json::json!(created.context_id),
            ),
            (
                "session_id".to_string(),
                serde_json::json!(created.session_id),
            ),
            (
                "activation_id".to_string(),
                serde_json::json!(created.activation_id),
            ),
            ("thread_id".to_string(), serde_json::json!("wrong-thread")),
            (
                "tool_call_id".to_string(),
                serde_json::json!(created.tool_call_id),
            ),
            (
                "tool_name".to_string(),
                serde_json::json!(created.tool_name),
            ),
        ]),
    );

    assert!(store
        .finish_execution_job_with_event(
            &created.id,
            terminal_job.revision,
            Some("legacy-claim"),
            terminal,
            &misrouted,
            false,
        )
        .await
        .is_err());
    assert!(store
        .query(QueryFilter {
            event_id: Some(event_id),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn execution_job_requeue_follows_the_persisted_side_effect_boundary() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let created = seed_execution_job(
        &store,
        "safe-requeue",
        false,
        ExecutionRetrySafety::Idempotent,
    )
    .await;
    let claimed = match store
        .claim_execution_job(
            &created.id,
            created.revision,
            "crashed-worker",
            "claim-requeue",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected claim: {other:?}"),
    };
    let requeued = match store
        .requeue_execution_job(&claimed.id, claimed.revision)
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected requeue: {other:?}"),
    };
    assert_eq!(requeued.status, ExecutionJobStatus::Queued);
    assert!(requeued.claim_token.is_none());
    assert!(requeued.claimed_by.is_none());

    let unsafe_created = seed_execution_job(
        &store,
        "unsafe-requeue",
        false,
        ExecutionRetrySafety::AtMostOnce,
    )
    .await;
    let unsafe_claimed = match store
        .claim_execution_job(
            &unsafe_created.id,
            unsafe_created.revision,
            "crashed-worker",
            "claim-unsafe",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected unsafe claim: {other:?}"),
    };
    let clean_at_most_once = match store
        .requeue_execution_job(&unsafe_claimed.id, unsafe_claimed.revision)
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected clean at-most-once requeue: {other:?}"),
    };
    let started_claim = match store
        .claim_execution_job(
            &clean_at_most_once.id,
            clean_at_most_once.revision,
            "crashed-worker",
            "claim-started-unsafe",
            Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected started at-most-once claim: {other:?}"),
    };
    let started_claim = match store
        .heartbeat_execution_job(
            &started_claim.id,
            started_claim.revision,
            "claim-started-unsafe",
            Utc::now() + chrono::Duration::minutes(1),
            Some(Utc::now()),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(job) => job,
        other => panic!("unexpected started at-most-once heartbeat: {other:?}"),
    };
    assert!(matches!(
        store
            .requeue_execution_job(&started_claim.id, started_claim.revision)
            .await
            .unwrap(),
        ExecutionJobMutation::Rejected { .. }
    ));
}

#[tokio::test]
async fn cancelled_immediate_transaction_does_not_poison_the_pooled_writer() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let pool = store.pool.clone();
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let transaction = begin_immediate_sqlite_transaction(&pool).await.unwrap();
        entered_tx.send(()).unwrap();
        release_rx.await.unwrap();
        transaction.rollback().await.unwrap();
    });
    entered_rx.await.unwrap();

    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    drop(release_tx);

    tokio::time::timeout(Duration::from_secs(2), async {
        let mut transaction = begin_immediate_sqlite_transaction(&store.pool).await?;
        sqlx::query("UPDATE runtime_timers SET updated_at = updated_at WHERE 1 = 0")
            .execute(&mut *transaction)
            .await?;
        transaction.commit().await
    })
    .await
    .expect("a cancelled transaction must not retain SQLite's writer lock")
    .unwrap();
}

#[tokio::test]
async fn delivery_flush_rearm_never_crosses_first_result_max_wait() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let (_context_id, session_id, threads) = seed_delivery_fixture(&store, "max-wait", 2).await;
    let first_at = Utc::now() - chrono::Duration::seconds(1);
    mark_delivery_pending(
        &store,
        &threads[0],
        "first result",
        "first-result-event",
        first_at,
    )
    .await;
    let first = store
        .arm_delivery_flush_timer("delivery-max-wait", &session_id, 10, 3, 64)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first.generation, 1);
    assert_eq!(first.due_at, first_at + chrono::Duration::seconds(3));

    let second_at = first_at + chrono::Duration::seconds(2);
    mark_delivery_pending(
        &store,
        &threads[1],
        "second result",
        "second-result-event",
        second_at,
    )
    .await;
    let rearmed = store
        .arm_delivery_flush_timer("delivery-max-wait", &session_id, 10, 3, 1)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rearmed.generation, 2);
    assert_eq!(
        rearmed.due_at,
        first_at + chrono::Duration::seconds(3),
        "a late adjacent completion must not extend the first result past max_wait"
    );
    assert_eq!(
        rearmed.payload["completed_thread_ids"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "one durable timer generation must never exceed its configured snapshot bound"
    );
    assert!(
        store
            .list_pending_delivery_sessions(64)
            .await
            .unwrap()
            .is_empty(),
        "startup recovery must not replace a live Delivery Timer generation"
    );

    store.pool.close().await;
    drop(store);
    let reopened = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let recovered = reopened
        .arm_delivery_flush_timer("delivery-max-wait", &session_id, 10, 3, 1)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.generation, 3);
    assert_eq!(
        recovered.due_at,
        first_at + chrono::Duration::seconds(3),
        "restart recovery must preserve the original first-result deadline"
    );
}

#[tokio::test]
async fn bounded_delivery_snapshot_rearms_the_remaining_results() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let (context_id, session_id, threads) =
        seed_delivery_fixture(&store, "bounded-continuation", 2).await;
    let pending_at = Utc::now() - chrono::Duration::seconds(5);
    for (index, thread) in threads.iter().enumerate() {
        mark_delivery_pending(
            &store,
            thread,
            &format!("result {index}"),
            &format!("bounded-result-{index}"),
            pending_at + chrono::Duration::milliseconds(index as i64),
        )
        .await;
    }

    let first = store
        .arm_delivery_flush_timer("delivery-bounded", &session_id, 1, 3, 1)
        .await
        .unwrap()
        .unwrap();
    let first_ids = first.payload["completed_thread_ids"].as_array().unwrap();
    assert_eq!(first_ids, &[serde_json::json!(threads[0].id.clone())]);
    let claimed = store
        .claim_due_runtime_timers(
            Utc::now(),
            "delivery-test-worker",
            Utc::now() + chrono::Duration::seconds(30),
            1,
        )
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);

    let reply = Event::new(
        "delivery-bounded-reply".to_string(),
        "Runtime-Delivery".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/reply".to_string(),
        serde_json::json!({
            "context_id": context_id,
            "session_id": session_id.clone(),
            "covers": [threads[0].id.clone()],
            "text": "result 0"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert_eq!(
        store
            .commit_delivery_flush_reply("delivery-bounded", claimed[0].generation, &reply,)
            .await
            .unwrap(),
        DeliveryFlushCommit::Committed
    );

    let next = store
        .arm_delivery_flush_timer("delivery-bounded", &session_id, 1, 3, 1)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(next.generation, first.generation + 1);
    assert_eq!(
        next.payload["completed_thread_ids"].as_array().unwrap(),
        &[serde_json::json!(threads[1].id.clone())]
    );
}

#[tokio::test]
async fn delivery_flush_generation_fence_and_event_outbox_are_idempotent() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let (context_id, session_id, threads) = seed_delivery_fixture(&store, "fence", 1).await;
    let pending_at = Utc::now();
    mark_delivery_pending(
        &store,
        &threads[0],
        "fenced result",
        "fenced-result-event",
        pending_at,
    )
    .await;
    let stale = store
        .arm_delivery_flush_timer("delivery-fence", &session_id, 1, 3, 64)
        .await
        .unwrap()
        .unwrap();
    let current = store
        .arm_delivery_flush_timer("delivery-fence", &session_id, 1, 3, 64)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.generation, stale.generation + 1);
    let claimed = store
        .claim_due_runtime_timers(
            Utc::now() + chrono::Duration::seconds(10),
            "delivery-claim",
            Utc::now() + chrono::Duration::seconds(40),
            8,
        )
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].generation, current.generation);

    let mut event = Event::new(
        "delivery-ready-fenced".to_string(),
        "Runtime-Delivery".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/thread_completion_ready".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), serde_json::json!(context_id)),
            ("session_id".to_string(), serde_json::json!(session_id)),
            (
                "root_turn_id".to_string(),
                serde_json::json!("delivery-ready-fenced"),
            ),
            ("thread_kind".to_string(), serde_json::json!("delivery")),
        ]),
    );
    event.timestamp = pending_at;
    let delivery_thread = NewThread {
        response_annotations: crate::response_annotations::Protocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: stable_thread_id(&event.id),
        agent_id: threads[0].agent_id.clone(),
        context_id: context_id.clone(),
        session_id: session_id.clone(),
        initiating_principal_id: None,
        root_turn_id: event.id.clone(),
        kind: ThreadKind::Delivery,
        executor_kind: "self".to_string(),
        executor_id: None,
        target_id: None,
        supervision: ThreadSupervision::runtime("delivery-router"),
    };
    assert_eq!(
        store
            .commit_delivery_flush("delivery-fence", stale.generation, &event, &delivery_thread,)
            .await
            .unwrap(),
        DeliveryFlushCommit::Stale
    );
    assert_eq!(
        store
            .commit_delivery_flush(
                "delivery-fence",
                current.generation,
                &event,
                &delivery_thread,
            )
            .await
            .unwrap(),
        DeliveryFlushCommit::Committed
    );
    assert_eq!(
        store
            .commit_delivery_flush(
                "delivery-fence",
                current.generation,
                &event,
                &delivery_thread,
            )
            .await
            .unwrap(),
        DeliveryFlushCommit::Existing {
            event_id: event.id.clone()
        }
    );
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(event.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    let signals = store
        .list_context_thread_signals(&context_id, Some(ThreadSignalStatus::Pending))
        .await
        .unwrap();
    assert_eq!(signals.len(), 1);
    assert_eq!(signals[0].event_id, event.id);
    assert_eq!(signals[0].thread_id, delivery_thread.id);
}

#[tokio::test]
async fn delivery_flush_reply_atomically_covers_singleton_without_signal_outbox() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let (context_id, session_id, threads) = seed_delivery_fixture(&store, "direct-fence", 1).await;
    let pending_at = Utc::now();
    mark_delivery_pending(
        &store,
        &threads[0],
        "direct result",
        "direct-result-event",
        pending_at,
    )
    .await;
    let stale = store
        .arm_delivery_flush_timer("delivery-direct-fence", &session_id, 1, 3, 64)
        .await
        .unwrap()
        .unwrap();
    let current = store
        .arm_delivery_flush_timer("delivery-direct-fence", &session_id, 1, 3, 64)
        .await
        .unwrap()
        .unwrap();
    let claimed = store
        .claim_due_runtime_timers(
            Utc::now() + chrono::Duration::seconds(10),
            "delivery-direct-claim",
            Utc::now() + chrono::Duration::seconds(40),
            8,
        )
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].generation, current.generation);

    let mut event = Event::new(
        "delivery-direct-reply".to_string(),
        "Runtime-Delivery".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/reply".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), serde_json::json!(context_id)),
            ("session_id".to_string(), serde_json::json!(session_id)),
            ("covers".to_string(), serde_json::json!([threads[0].id])),
            ("text".to_string(), serde_json::json!("direct result")),
        ]),
    );
    event.timestamp = pending_at;
    assert_eq!(
        store
            .commit_delivery_flush_reply("delivery-direct-fence", stale.generation, &event,)
            .await
            .unwrap(),
        DeliveryFlushCommit::Stale
    );
    assert_eq!(
        store
            .commit_delivery_flush_reply("delivery-direct-fence", current.generation, &event,)
            .await
            .unwrap(),
        DeliveryFlushCommit::Committed
    );
    assert_eq!(
        store
            .commit_delivery_flush_reply("delivery-direct-fence", current.generation, &event,)
            .await
            .unwrap(),
        DeliveryFlushCommit::Existing {
            event_id: event.id.clone()
        }
    );
    assert_eq!(
        store
            .get_thread(&threads[0].id)
            .await
            .unwrap()
            .unwrap()
            .delivery_status,
        DeliveryStatus::Delivered
    );
}

#[tokio::test]
async fn migrates_runtime_timer_check_to_bounded_wait_kinds_without_losing_rows() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE runtime_timers (
            id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL CHECK(generation >= 0),
            kind TEXT NOT NULL CHECK(kind IN ('schedule', 'objective_wait', 'objective_lease', 'background_wake', 'activation_lease')),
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
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        "INSERT INTO runtime_timers (id, generation, kind, owner_id, due_at, status, payload_json, created_at, updated_at) VALUES ('legacy-timer', 7, 'schedule', 'legacy-owner', ?, 'pending', '{}', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let store = SqliteStore::new(path).await.unwrap();
    let legacy = store
        .get_runtime_timer("legacy-timer")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(legacy.generation, 7);
    assert_eq!(legacy.kind, RuntimeTimerKind::Schedule);
    let delivery = store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: "new-delivery-timer".to_string(),
            generation: 1,
            kind: RuntimeTimerKind::DeliveryFlush,
            owner_id: "delivery-session".to_string(),
            due_at: Utc::now(),
            payload: serde_json::json!({}),
        })
        .await
        .unwrap();
    assert_eq!(delivery.kind, RuntimeTimerKind::DeliveryFlush);
    let thread_wait = store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: "new-thread-wait-timer".to_string(),
            generation: 2,
            kind: RuntimeTimerKind::ThreadWait,
            owner_id: "waiting-thread".to_string(),
            due_at: Utc::now(),
            payload: serde_json::json!({"wait_secs": 60}),
        })
        .await
        .unwrap();
    assert_eq!(thread_wait.kind, RuntimeTimerKind::ThreadWait);
}

#[tokio::test]
async fn runtime_timer_claim_is_leased_and_generation_safe() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let now = Utc::now();
    let created = store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: "timer-generation-safe".to_string(),
            generation: 1,
            kind: RuntimeTimerKind::Schedule,
            owner_id: "schedule-generation-safe".to_string(),
            due_at: now - chrono::Duration::seconds(1),
            payload: serde_json::json!({"revision": 1}),
        })
        .await
        .unwrap();
    assert_eq!(created.status, RuntimeTimerStatus::Pending);

    let first = store
        .claim_due_runtime_timers(now, "claim-first", now + chrono::Duration::seconds(30), 8)
        .await
        .unwrap();
    assert_eq!(first.len(), 1);
    assert!(store
        .claim_due_runtime_timers(now, "claim-second", now + chrono::Duration::seconds(30), 8,)
        .await
        .unwrap()
        .is_empty());

    let advanced = store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: "timer-generation-safe".to_string(),
            generation: 2,
            kind: RuntimeTimerKind::Schedule,
            owner_id: "schedule-generation-safe".to_string(),
            due_at: now,
            payload: serde_json::json!({"revision": 2}),
        })
        .await
        .unwrap();
    assert_eq!(advanced.generation, 2);
    assert_eq!(advanced.status, RuntimeTimerStatus::Pending);
    assert!(!store
        .complete_runtime_timer("timer-generation-safe", 1, "claim-first")
        .await
        .unwrap());

    let second = store
        .claim_due_runtime_timers(now, "claim-second", now + chrono::Duration::seconds(30), 8)
        .await
        .unwrap();
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].generation, 2);
    assert!(!store
        .cancel_runtime_timer("timer-generation-safe")
        .await
        .unwrap());
    assert!(!store
        .retry_runtime_timer(
            "timer-generation-safe",
            2,
            "wrong-claim",
            now + chrono::Duration::minutes(1),
            Some("must not win"),
        )
        .await
        .unwrap());
    assert!(store
        .complete_runtime_timer("timer-generation-safe", 2, "claim-second")
        .await
        .unwrap());

    let same_generation = store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: "timer-generation-safe".to_string(),
            generation: 2,
            kind: RuntimeTimerKind::Schedule,
            owner_id: "schedule-generation-safe".to_string(),
            due_at: now,
            payload: serde_json::json!({"revision": 2, "duplicate": true}),
        })
        .await
        .unwrap();
    assert_eq!(same_generation.status, RuntimeTimerStatus::Fired);
    assert!(!store
        .cancel_runtime_timer("timer-generation-safe")
        .await
        .unwrap());

    store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: "timer-cancel-pending".to_string(),
            generation: 1,
            kind: RuntimeTimerKind::Schedule,
            owner_id: "schedule-cancel-pending".to_string(),
            due_at: now + chrono::Duration::minutes(1),
            payload: serde_json::json!({}),
        })
        .await
        .unwrap();
    assert!(store
        .cancel_runtime_timer("timer-cancel-pending")
        .await
        .unwrap());
    assert_eq!(
        store
            .get_runtime_timer("timer-cancel-pending")
            .await
            .unwrap()
            .unwrap()
            .status,
        RuntimeTimerStatus::Cancelled
    );

    store
        .upsert_runtime_timer(NewRuntimeTimer {
            id: "timer-expired-lease".to_string(),
            generation: 1,
            kind: RuntimeTimerKind::Schedule,
            owner_id: "schedule-expired-lease".to_string(),
            due_at: now,
            payload: serde_json::json!({}),
        })
        .await
        .unwrap();
    assert_eq!(
        store
            .claim_due_runtime_timers(now, "crashed-worker", now + chrono::Duration::seconds(1), 8,)
            .await
            .unwrap()
            .len(),
        1
    );
    let recovered = store
        .claim_due_runtime_timers(
            now + chrono::Duration::seconds(2),
            "restarted-worker",
            now + chrono::Duration::seconds(32),
            8,
        )
        .await
        .unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].claimed_by.as_deref(), Some("restarted-worker"));
}

#[tokio::test]
async fn migrates_legacy_evaluation_work_items_into_thread_activations() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE agents (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
            root_context_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE cognitive_contexts (
            id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL,
            status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            seed_context_id TEXT, seed_context_version INTEGER, seed_snapshot_hash TEXT,
            seed_projection TEXT, requested_hard_token_limit INTEGER,
            token_budget_revision INTEGER NOT NULL DEFAULT 0
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            parent_session_id TEXT,
            title TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_activity_at TEXT NOT NULL
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE evaluation_work_items (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            trigger_event_id TEXT NOT NULL UNIQUE,
            trigger_sequence INTEGER NOT NULL,
            trigger_kind TEXT NOT NULL,
            parent_work_item_id TEXT,
            root_turn_id TEXT NOT NULL,
            context_snapshot_version INTEGER,
            status TEXT NOT NULL,
            claimed_by TEXT,
            lease_expires_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE evaluation_outcomes (
            work_item_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            disposition TEXT NOT NULL,
            event_id TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            FOREIGN KEY(work_item_id) REFERENCES evaluation_work_items(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE work_threads (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            root_turn_id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            executor_kind TEXT NOT NULL,
            executor_id TEXT,
            result_text TEXT,
            result_event_id TEXT,
            delivery_status TEXT NOT NULL,
            delivery_event_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE work_thread_outcomes (
            thread_id TEXT PRIMARY KEY,
            root_turn_id TEXT NOT NULL UNIQUE,
            work_item_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            disposition TEXT NOT NULL,
            event_id TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            FOREIGN KEY(thread_id) REFERENCES work_threads(id) ON DELETE CASCADE,
            FOREIGN KEY(work_item_id) REFERENCES evaluation_work_items(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    let now = Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO agents (id, title, status, root_context_id, created_at, updated_at) VALUES ('agent', 'agent', 'active', 'context', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES ('context', 'agent', 'context', 'active', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO sessions (id, agent_id, context_id, title, status, created_at, updated_at, last_activity_at) VALUES ('session', 'agent', 'context', 'legacy', 'active', ?, ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO evaluation_work_items
           (id, revision, agent_id, context_id, session_id, trigger_event_id,
            trigger_sequence, trigger_kind, parent_work_item_id, root_turn_id,
            status, created_at, updated_at)
           VALUES ('legacy-activation', 1, 'agent', 'context', 'session',
                   'event', 7, 'chat/tool_output', NULL, 'root',
                   'waiting_tool', ?, ?)"#,
    )
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO work_threads (id, revision, agent_id, context_id, session_id, root_turn_id, kind, status, executor_kind, delivery_status, created_at, updated_at) VALUES ('legacy-thread', 1, 'agent', 'context', 'session', 'root', 'work', 'active', 'self', 'none', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO work_thread_outcomes (thread_id, root_turn_id, work_item_id, session_id, disposition, event_id, created_at) VALUES ('legacy-thread', 'root', 'legacy-activation', 'session', 'deliver', 'legacy-result', ?)",
    )
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let store = SqliteStore::new(path).await.unwrap();
    let migrated = store
        .get_thread_activation("legacy-activation")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(migrated.status, ThreadActivationStatus::Succeeded);
    let columns = sqlx::query("PRAGMA table_info(thread_activations)")
        .fetch_all(&store.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    assert!(columns.contains("parent_activation_id"));
    assert!(!columns.contains("parent_work_item_id"));
    let legacy_table = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'evaluation_work_items'",
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert_eq!(legacy_table, 0);
    for legacy in ["work_threads", "work_thread_outcomes"] {
        let count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .bind(legacy)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(count, 0);
    }
    assert_eq!(
        store
            .get_thread("legacy-thread")
            .await
            .unwrap()
            .unwrap()
            .kind,
        ThreadKind::Execution
    );
    let outcome_columns = sqlx::query("PRAGMA table_info(thread_outcomes)")
        .fetch_all(&store.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    assert!(outcome_columns.contains("activation_id"));
    assert!(!outcome_columns.contains("work_item_id"));
    let outcome_foreign_keys = sqlx::query("PRAGMA foreign_key_list(evaluation_outcomes)")
        .fetch_all(&store.pool)
        .await
        .unwrap();
    assert!(outcome_foreign_keys
        .iter()
        .any(|row| row.get::<String, _>("table") == "thread_activations"));
}

#[tokio::test]
async fn test_sqlite_event_store() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp_file.path().to_str().unwrap())
            .await
            .unwrap(),
    );

    let mut payload = serde_json::Map::new();
    payload.insert("key".to_string(), serde_json::json!("value"));
    payload.insert("session_id".to_string(), serde_json::json!("session-a"));

    let ev = Event::new(
        "ev_1".to_string(),
        "actor_1".to_string(),
        "type_1".to_string(),
        "chat/topic_1".to_string(),
        payload,
    );

    store.append(ev).await.unwrap();

    let filter = QueryFilter {
        session_id: Some("session-a".to_string()),
        topic: Some("chat/*".to_string()),
        ..Default::default()
    };

    let results = store.query(filter).await.unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].id, "ev_1");
    assert_eq!(
        results[0].payload.get("key").unwrap().as_str().unwrap(),
        "value"
    );

    let other_session = store
        .query(QueryFilter {
            session_id: Some("session-b".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(other_session.is_empty());
}

#[tokio::test]
async fn schema_enforces_one_active_mount_per_session() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "context-schema-test".to_string(),
            agent_id: "agent-schema-test".to_string(),
            title: "Schema Test".to_string(),
        })
        .await
        .unwrap();
    let now = Utc::now().to_rfc3339();
    sqlx::query(
        r#"INSERT INTO sessions
           (id, agent_id, context_id, parent_session_id, title, status,
            created_at, updated_at, last_activity_at)
           VALUES (?, ?, ?, NULL, ?, 'active', ?, ?, ?)"#,
    )
    .bind("session-one-active-mount")
    .bind("agent-schema-test")
    .bind("context-schema-test")
    .bind("Schema Test")
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO session_mounts
           (session_id, generation, context_id, mount_kind, mounted_at, unmounted_at)
           VALUES (?, 1, ?, 'existing_context', ?, NULL)"#,
    )
    .bind("session-one-active-mount")
    .bind("context-schema-test")
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    let duplicate = sqlx::query(
        r#"INSERT INTO session_mounts
           (session_id, generation, context_id, mount_kind, mounted_at, unmounted_at)
           VALUES (?, 2, ?, 'existing_context', ?, NULL)"#,
    )
    .bind("session-one-active-mount")
    .bind("context-schema-test")
    .bind(&now)
    .execute(&store.pool)
    .await;
    assert!(duplicate.is_err());
}

#[tokio::test]
async fn event_causal_route_is_projected_and_exactly_queryable() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let event = |id: &str, thread_id: &str| {
        Event::new(
            id.to_string(),
            "Runtime-Orchestrator".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            [
                ("context_id".to_string(), serde_json::json!("context-a")),
                ("session_id".to_string(), serde_json::json!("session-a")),
                ("thread_id".to_string(), serde_json::json!(thread_id)),
                (
                    "activation_id".to_string(),
                    serde_json::json!("activation-a"),
                ),
                ("root_turn_id".to_string(), serde_json::json!("turn-root-a")),
                ("objective_id".to_string(), serde_json::json!("objective-a")),
            ]
            .into_iter()
            .collect(),
        )
    };
    store.append(event("causal-a", "thread-a")).await.unwrap();
    store.append(event("causal-b", "thread-b")).await.unwrap();

    let events = store
        .query(QueryFilter {
            context_id: Some("context-a".to_string()),
            session_id: Some("session-a".to_string()),
            topic: Some("runtime/model_attempt_state".to_string()),
            thread_id: Some("thread-a".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].id, "causal-a");

    let projected = sqlx::query(
        "SELECT thread_id, activation_id, root_turn_id, objective_id FROM events WHERE id = ?",
    )
    .bind("causal-a")
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert_eq!(
        projected.get::<Option<String>, _>("thread_id").as_deref(),
        Some("thread-a")
    );
    assert_eq!(
        projected
            .get::<Option<String>, _>("activation_id")
            .as_deref(),
        Some("activation-a")
    );
    assert_eq!(
        projected
            .get::<Option<String>, _>("root_turn_id")
            .as_deref(),
        Some("turn-root-a")
    );
    assert_eq!(
        projected
            .get::<Option<String>, _>("objective_id")
            .as_deref(),
        Some("objective-a")
    );
}

#[tokio::test]
async fn legacy_thread_events_are_lazily_projected_once_without_payload_search() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .append(Event::new(
            "legacy-thread-event".to_string(),
            "Runtime-Orchestrator".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            serde_json::json!({
                "context_id": "legacy-context",
                "session_id": "legacy-session",
                "route": {
                    "thread_id": "legacy-thread",
                    "activation_id": "legacy-activation",
                    "root_turn_id": "legacy-root"
                }
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();
    // Simulate an Event written before the causal projection migration.
    sqlx::query(
        "UPDATE events SET thread_id = NULL, activation_id = NULL, root_turn_id = NULL, objective_id = NULL WHERE id = ?",
    )
    .bind("legacy-thread-event")
    .execute(&store.pool)
    .await
    .unwrap();

    store
        .backfill_causal_projection_for_thread(
            "legacy-context",
            "legacy-session",
            "legacy-thread",
            "runtime/model_attempt_state",
        )
        .await
        .unwrap();
    let projected = store
        .query(QueryFilter {
            context_id: Some("legacy-context".to_string()),
            session_id: Some("legacy-session".to_string()),
            topic: Some("runtime/model_attempt_state".to_string()),
            thread_id: Some("legacy-thread".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(projected.len(), 1);
    let markers = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM event_causal_projection_backfills WHERE context_id = ? AND session_id = ? AND thread_id = ?",
    )
    .bind("legacy-context")
    .bind("legacy-session")
    .bind("legacy-thread")
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert_eq!(markers, 1);
}

#[tokio::test]
async fn a_thread_spanning_the_projection_upgrade_is_filled_completely() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let event = |id: &str| {
        Event::new(
            id.to_string(),
            "Runtime-Orchestrator".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            serde_json::json!({
                "context_id": "mixed-context",
                "session_id": "mixed-session",
                "thread_id": "mixed-thread"
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    };
    store.append(event("legacy-row")).await.unwrap();
    store.append(event("projected-row")).await.unwrap();
    // Only one row predates the causal columns, so the indexed query still
    // returns the other one. A caller that asks for the fill only when the
    // query came back empty would never repair this Thread.
    sqlx::query("UPDATE events SET thread_id = NULL WHERE id = ?")
        .bind("legacy-row")
        .execute(&store.pool)
        .await
        .unwrap();
    let filter = || QueryFilter {
        context_id: Some("mixed-context".to_string()),
        session_id: Some("mixed-session".to_string()),
        topic: Some("runtime/model_attempt_state".to_string()),
        thread_id: Some("mixed-thread".to_string()),
        ..QueryFilter::default()
    };
    assert_eq!(store.query(filter()).await.unwrap().len(), 1);

    store
        .backfill_causal_projection_for_thread(
            "mixed-context",
            "mixed-session",
            "mixed-thread",
            "runtime/model_attempt_state",
        )
        .await
        .unwrap();
    let repaired = store.query(filter()).await.unwrap();
    assert_eq!(repaired.len(), 2, "legacy half of the Thread stayed hidden");

    // The marker settles later polls without opening a write transaction.
    store
        .backfill_causal_projection_for_thread(
            "mixed-context",
            "mixed-session",
            "mixed-thread",
            "runtime/model_attempt_state",
        )
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM event_causal_projection_backfills WHERE thread_id = ?",
        )
        .bind("mixed-thread")
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1
    );
}

#[tokio::test]
async fn legacy_causal_projection_backfill_is_bounded_and_resumable() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    for index in 0..40 {
        let id = format!("bounded-legacy-{index:02}");
        store
            .append(Event::new(
                id.clone(),
                "Runtime-Orchestrator".to_string(),
                "runtime_control".to_string(),
                "runtime/model_attempt_state".to_string(),
                serde_json::json!({
                    "context_id": "bounded-context",
                    "session_id": "bounded-session",
                    "route": {
                        "thread_id": "bounded-thread",
                        "activation_id": format!("bounded-activation-{index:02}"),
                        "root_turn_id": "bounded-root"
                    }
                })
                .as_object()
                .unwrap()
                .clone(),
            ))
            .await
            .unwrap();
    }
    sqlx::query(
        "UPDATE events SET thread_id = NULL, activation_id = NULL, root_turn_id = NULL, objective_id = NULL WHERE context_id = ?",
    )
    .bind("bounded-context")
    .execute(&store.pool)
    .await
    .unwrap();

    store
        .backfill_causal_projection_for_thread(
            "bounded-context",
            "bounded-session",
            "bounded-thread",
            "runtime/model_attempt_state",
        )
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM events WHERE context_id = ? AND thread_id = ?",
        )
        .bind("bounded-context")
        .bind("bounded-thread")
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        32,
        "one Dashboard inspection must migrate only one bounded batch",
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM event_causal_projection_backfills WHERE thread_id = ?",
        )
        .bind("bounded-thread")
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        0,
        "a partial batch must not claim that the projection is complete",
    );

    store
        .backfill_causal_projection_for_thread(
            "bounded-context",
            "bounded-session",
            "bounded-thread",
            "runtime/model_attempt_state",
        )
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM events WHERE context_id = ? AND thread_id = ?",
        )
        .bind("bounded-context")
        .bind("bounded-thread")
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        40,
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM event_causal_projection_backfills WHERE thread_id = ?",
        )
        .bind("bounded-thread")
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1,
    );
}

#[tokio::test]
async fn failed_dialogue_turn_restarts_in_place_and_fences_old_generation() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "retry-context".to_string(),
            agent_id: "retry-agent".to_string(),
            title: "Retry Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "retry-session".to_string(),
            agent_id: "retry-agent".to_string(),
            context_id: "retry-context".to_string(),
            parent_session_id: None,
            title: "Retry Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    bind_message_test_principal(&store, "retry-session", "principal-retry").await;
    let root = Event::new(
        "retry-root".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "retry-context",
            "session_id": "retry-session",
            "text": "do it"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(root.clone()).await.unwrap();
    let root_sequence = store
        .query(QueryFilter {
            event_id: Some(root.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "retry-thread".to_string(),
            agent_id: "retry-agent".to_string(),
            context_id: "retry-context".to_string(),
            session_id: "retry-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: root.id.clone(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: "retry-root-signal".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: root.id.clone(),
                principal_id: None,
                sequence: root_sequence,
                kind: root.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "retry-old-activation".to_string(),
                agent_id: "retry-agent".to_string(),
                context_id: "retry-context".to_string(),
                session_id: "retry-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: root.id.clone(),
                trigger_sequence: root_sequence,
                trigger_kind: root.topic.clone(),
                parent_activation_id: None,
                root_turn_id: root.id.clone(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    let running = match store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            ThreadActivationStatus::Running,
            Some("test-runtime"),
            Some(Utc::now() + chrono::Duration::seconds(30)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(record) => record,
        other => panic!("unexpected activation mutation: {other:?}"),
    };
    let mut attached_supervision = crate::memory::ThreadSupervision::attached(
        thread.id.clone(),
        thread.generation,
        "retry-origin-activation",
    );
    attached_supervision.thread_group_id = Some("retry-attached-group".to_string());
    let attached = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "retry-attached-child".to_string(),
            agent_id: "retry-agent".to_string(),
            context_id: "retry-context".to_string(),
            session_id: "retry-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "retry-attached-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "model".to_string(),
            executor_id: None,
            target_id: None,
            supervision: attached_supervision,
        })
        .await
        .unwrap();
    let group_time = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO thread_groups
           (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
            generation, policy, required_count, terminal_count, successful_count,
            status, completion_contract_json, terminal_summary_json, created_at, updated_at)
           VALUES (?, 1, ?, ?, 'thread', ?, ?, 'all', 1, 0, 0,
                   'open', '{}', '{}', ?, ?)"#,
    )
    .bind("retry-attached-group")
    .bind("retry-context")
    .bind("retry-session")
    .bind(&thread.id)
    .bind(i64::try_from(thread.generation).unwrap())
    .bind(&group_time)
    .bind(&group_time)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO thread_group_members
           (group_id, thread_id, ordinal, required, status, created_at, updated_at)
           VALUES (?, ?, 0, 1, 'pending', ?, ?)"#,
    )
    .bind("retry-attached-group")
    .bind(&attached.id)
    .bind(&group_time)
    .bind(&group_time)
    .execute(&store.pool)
    .await
    .unwrap();
    let premature_reply = Event::new(
        "retry-premature-reply".to_string(),
        "Runtime-Orchestrator".to_string(),
        "assistant_message".to_string(),
        "chat/reply".to_string(),
        serde_json::json!({
            "context_id": "retry-context",
            "session_id": "retry-session",
            "principal_id": "principal-retry",
            "root_turn_id": "retry-root",
            "thread_id": "retry-thread",
            "disposition": "deliver",
            "text": "finished too early"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert_eq!(
        store
            .commit_activation_outcome(&running.id, &premature_reply)
            .await
            .unwrap(),
        ActivationOutcomeCommit::DeferredByOpenThreadGroups {
            group_ids: vec!["retry-attached-group".to_string()],
        },
        "a successor Activation must not finish the parent Thread while its generation owns required attached work",
    );
    assert!(store
        .query(QueryFilter {
            event_id: Some(premature_reply.id),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .is_empty());
    sqlx::query("DELETE FROM thread_groups WHERE id = ?")
        .bind("retry-attached-group")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM threads WHERE id = ?")
        .bind(&attached.id)
        .execute(&store.pool)
        .await
        .unwrap();
    let failure = Event::new(
        "retry-failure-reply".to_string(),
        "Runtime-Orchestrator".to_string(),
        "assistant_message".to_string(),
        "chat/reply".to_string(),
        serde_json::json!({
            "context_id": "retry-context",
            "session_id": "retry-session",
            "root_turn_id": "retry-root",
            "thread_id": "retry-thread",
            "disposition": "deliver",
            "text": "provider failed",
            "runtime_failure_kind": "network",
            "runtime_failure_stage": "llm_completion"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    // Inject a failure after the immutable outcome Event has been appended
    // but before the terminal projection can be inserted. SQLite must roll
    // the entire Kernel transaction back: no Event, terminal Thread,
    // terminal Activation, acknowledged Signal, Group or Delivery fragment
    // may survive for a Reconciler to repair later.
    sqlx::query(
        r#"CREATE TRIGGER fail_thread_outcome_insert
           BEFORE INSERT ON thread_outcomes
           BEGIN
             SELECT RAISE(ABORT, 'injected terminal commit failure');
           END"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    assert!(store
        .commit_activation_outcome(&running.id, &failure)
        .await
        .is_err());
    assert!(store
        .query(QueryFilter {
            event_id: Some(failure.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .get_thread_activation(&running.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );
    assert_eq!(
        store
            .get_thread("retry-thread")
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        ThreadLifecycle::Open
    );
    assert_eq!(
        store.list_activation_signals(&running.id).await.unwrap()[0].status,
        ThreadSignalStatus::Claimed
    );
    sqlx::query("DROP TRIGGER fail_thread_outcome_insert")
        .execute(&store.pool)
        .await
        .unwrap();

    assert_eq!(
        store
            .commit_activation_outcome(&running.id, &failure)
            .await
            .unwrap(),
        ActivationOutcomeCommit::Committed {
            ready_signal_event_ids: Vec::new(),
            ready_supervisor_event_ids: Vec::new()
        }
    );
    // Thread, Activation and the failure outcome are one authoritative
    // transaction.  A crash after commit must not leave a live physical
    // Activation behind a terminal DialogueTurn.
    assert_eq!(
        store
            .get_thread_activation(&running.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ThreadActivationStatus::Failed
    );
    let consumed_signals = store.list_activation_signals(&running.id).await.unwrap();
    assert_eq!(consumed_signals.len(), 1);
    assert_eq!(consumed_signals[0].status, ThreadSignalStatus::Acknowledged);
    let failed_thread = store.get_thread("retry-thread").await.unwrap().unwrap();
    assert_eq!(failed_thread.lifecycle, ThreadLifecycle::Failed);
    assert_eq!(
        failed_thread.result_event_id.as_deref(),
        Some(failure.id.as_str())
    );

    let retry_event = Event::new(
        "retry-request-event".to_string(),
        "Runtime-DialogueRetry".to_string(),
        crate::event::TYPE_INFER_REQUEST.to_string(),
        "chat/dialogue_retry".to_string(),
        serde_json::json!({
            "context_id": "retry-context",
            "session_id": "retry-session",
            "principal_id": "principal-retry",
            "root_turn_id": "retry-root",
            "thread_id": "retry-thread",
            "runtime_force_evaluation": true
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let request = DialogueTurnRetryRequest {
        expected_thread_revision: failed_thread.revision,
        expected_result_event_id: failure.id.clone(),
        recovery_target_id: None,
        event: retry_event.clone(),
    };
    assert_eq!(
        store.restart_dialogue_turn(request.clone()).await.unwrap(),
        DialogueTurnRetryMutation::Accepted {
            thread_id: "retry-thread".to_string(),
            generation: 2,
        }
    );
    assert_eq!(
        store.restart_dialogue_turn(request).await.unwrap(),
        DialogueTurnRetryMutation::Existing {
            thread_id: "retry-thread".to_string(),
            generation: 2,
        }
    );
    let reopened = store.get_thread("retry-thread").await.unwrap().unwrap();
    assert_eq!(reopened.lifecycle, ThreadLifecycle::Open);
    assert_eq!(reopened.generation, 2);
    assert!(reopened.result_event_id.is_none());
    let fenced_activation = store
        .get_thread_activation(&running.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fenced_activation.status, ThreadActivationStatus::Failed);
    assert!(fenced_activation.claimed_by.is_none());
    assert!(fenced_activation.lease_expires_at.is_none());
    let retry_signal = store
        .list_context_thread_signals("retry-context", Some(ThreadSignalStatus::Pending))
        .await
        .unwrap()
        .into_iter()
        .find(|signal| signal.event_id == retry_event.id)
        .expect("retry must atomically append its Thread Signal");
    assert_eq!(retry_signal.thread_id, "retry-thread");
    assert_eq!(retry_signal.thread_generation, 2);

    let stale_outcome = Event::new(
        "retry-stale-outcome".to_string(),
        "Runtime-Orchestrator".to_string(),
        "assistant_message".to_string(),
        "chat/reply".to_string(),
        serde_json::json!({
            "context_id": "retry-context",
            "session_id": "retry-session",
            "root_turn_id": "retry-root",
            "thread_id": "retry-thread",
            "disposition": "deliver",
            "text": "late old reply"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert_eq!(
        store
            .commit_activation_outcome(&fenced_activation.id, &stale_outcome)
            .await
            .unwrap(),
        ActivationOutcomeCommit::StaleGeneration
    );
    assert!(store
        .query(QueryFilter {
            event_id: Some(stale_outcome.id),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .is_empty());

    let retry_sequence = store
        .query(QueryFilter {
            event_id: Some(retry_event.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let retry_activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: stable_thread_signal_id(&retry_event.id),
                thread_id: thread.id.clone(),
                thread_generation: reopened.generation,
                event_id: retry_event.id.clone(),
                principal_id: None,
                sequence: retry_sequence,
                kind: retry_event.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "retry-generation-2-activation".to_string(),
                agent_id: "retry-agent".to_string(),
                context_id: "retry-context".to_string(),
                session_id: "retry-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: retry_event.id.clone(),
                trigger_sequence: retry_sequence,
                trigger_kind: retry_event.topic.clone(),
                parent_activation_id: None,
                root_turn_id: root.id.clone(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(retry_activation.generation, 2);

    let late_tool = Event::new(
        "retry-late-tool-output".to_string(),
        "Runtime-Tool".to_string(),
        "tool_output".to_string(),
        "chat/tool_output".to_string(),
        serde_json::json!({
            "context_id": "retry-context",
            "session_id": "retry-session",
            "root_turn_id": "retry-root",
            "thread_id": "retry-thread",
            "activation_id": running.id,
            "text": "late generation-one tool result"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(late_tool.clone()).await.unwrap();
    let late_sequence = store
        .query(QueryFilter {
            event_id: Some(late_tool.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    assert!(store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: "retry-late-tool-signal".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: late_tool.id,
                principal_id: None,
                sequence: late_sequence,
                kind: late_tool.topic,
                parent_activation_id: Some(fenced_activation.id),
            },
            NewThreadActivation {
                id: "retry-must-not-create-activation".to_string(),
                agent_id: "retry-agent".to_string(),
                context_id: "retry-context".to_string(),
                session_id: "retry-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: "retry-late-tool-output".to_string(),
                trigger_sequence: late_sequence,
                trigger_kind: "chat/tool_output".to_string(),
                parent_activation_id: Some("retry-old-activation".to_string()),
                root_turn_id: root.id,
            },
            32,
        )
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .list_context_thread_signals("retry-context", Some(ThreadSignalStatus::Acknowledged),)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.id == "retry-late-tool-signal")
            .count(),
        1,
        "a late old-generation tool Signal must be acknowledged, never claimed",
    );
}

#[tokio::test]
async fn target_preflight_retry_atomically_adopts_selected_online_target() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "target-retry-context".to_string(),
            agent_id: "target-retry-agent".to_string(),
            title: "Target Retry Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "target-retry-session".to_string(),
            agent_id: "target-retry-agent".to_string(),
            context_id: "target-retry-context".to_string(),
            parent_session_id: None,
            title: "Target Retry Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    bind_message_test_principal(&store, "target-retry-session", "target-retry-principal").await;
    store
        .register_execution_target(ExecutionTargetRegistration {
            id: "target-retry-edge".to_string(),
            owner_principal_id: Some("target-retry-principal".to_string()),
            provider_node_id: Some("target-retry-node".to_string()),
            kind: ExecutionTargetKind::EdgeNode,
            name: "Target Retry Edge".to_string(),
            status: ExecutionTargetStatus::Online,
            platform: Some("linux".to_string()),
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: serde_json::json!({}),
            policy_digest: "target-retry-policy".to_string(),
            last_seen_at: Some(Utc::now()),
        })
        .await
        .unwrap();
    let root = Event::new(
        "target-retry-root".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "target-retry-context",
            "session_id": "target-retry-session",
            "text": "run this on my computer"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(root.clone()).await.unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "target-retry-thread".to_string(),
            agent_id: "target-retry-agent".to_string(),
            context_id: "target-retry-context".to_string(),
            session_id: "target-retry-session".to_string(),
            initiating_principal_id: Some("target-retry-principal".to_string()),
            root_turn_id: root.id.clone(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            // Covers rows produced by the pre-fix Runtime, which bound
            // the disabled local fallback before target validation.
            target_id: Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string()),
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let failure = Event::new(
        "target-retry-failure".to_string(),
        "Runtime-Orchestrator".to_string(),
        "assistant_message".to_string(),
        "chat/reply".to_string(),
        serde_json::json!({
            "context_id": "target-retry-context",
            "session_id": "target-retry-session",
            "root_turn_id": root.id,
            "thread_id": thread.id,
            "text": "connect a computer",
            "runtime_failure_kind": "execution_target_required",
            "runtime_failure_stage": "execution_target_preflight",
            "recovery_action": "connect_execution_target",
            "physical_action_started": false
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(failure.clone()).await.unwrap();
    sqlx::query(
        "UPDATE threads SET revision = revision + 1, status = 'failed', result_text = ?, result_event_id = ? WHERE id = ?",
    )
    .bind("connect a computer")
    .bind(&failure.id)
    .bind(&thread.id)
    .execute(&store.pool)
    .await
    .unwrap();
    let failed = store.get_thread(&thread.id).await.unwrap().unwrap();
    let retry_event = |id: &str| {
        Event::new(
            id.to_string(),
            "Runtime-DialogueRetry".to_string(),
            crate::event::TYPE_INFER_REQUEST.to_string(),
            "chat/dialogue_retry".to_string(),
            serde_json::json!({
                "context_id": "target-retry-context",
                "session_id": "target-retry-session",
                "principal_id": "target-retry-principal",
                "root_turn_id": "target-retry-root",
                "thread_id": "target-retry-thread",
                "runtime_force_evaluation": true
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    };
    assert!(matches!(
        store
            .restart_dialogue_turn(DialogueTurnRetryRequest {
                expected_thread_revision: failed.revision,
                expected_result_event_id: failure.id.clone(),
                recovery_target_id: None,
                event: retry_event("target-retry-without-device"),
            })
            .await
            .unwrap(),
        DialogueTurnRetryMutation::Rejected { .. }
    ));
    let request = DialogueTurnRetryRequest {
        expected_thread_revision: failed.revision,
        expected_result_event_id: failure.id,
        recovery_target_id: Some("target-retry-edge".to_string()),
        event: retry_event("target-retry-with-device"),
    };
    assert_eq!(
        store.restart_dialogue_turn(request.clone()).await.unwrap(),
        DialogueTurnRetryMutation::Accepted {
            thread_id: "target-retry-thread".to_string(),
            generation: 2,
        }
    );
    assert_eq!(
        store.restart_dialogue_turn(request).await.unwrap(),
        DialogueTurnRetryMutation::Existing {
            thread_id: "target-retry-thread".to_string(),
            generation: 2,
        }
    );
    let recovered = store
        .get_thread("target-retry-thread")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.lifecycle, ThreadLifecycle::Open);
    assert_eq!(recovered.generation, 2);
    assert_eq!(recovered.target_id.as_deref(), Some("target-retry-edge"));
    assert!(recovered.result_event_id.is_none());
}

#[tokio::test]
async fn round7_park_running_job_for_edge_approval_checks_immutable_match_on_replay() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let job_input = seed_execution_job_input(
        &store,
        "edge-immutable-replay",
        false,
        ExecutionRetrySafety::Idempotent,
    )
    .await;
    let job = store.create_execution_job(job_input.clone()).await.unwrap();
    let claimed = match store
        .claim_execution_job(
            &job.id,
            job.revision,
            "edge-worker-1",
            "claim-edge-1",
            Utc::now() + chrono::Duration::seconds(60),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(claimed) => claimed,
        other => panic!("unexpected claim result: {other:?}"),
    };
    let approval = new_approval_request(&claimed, ApprovalStatus::PendingHuman);
    let request_event = approval_request_event(&job_input, &approval);

    let first = store
        .park_running_job_for_edge_approval(
            &claimed.id,
            "claim-edge-1",
            approval.clone(),
            &request_event,
        )
        .await
        .unwrap();
    assert!(matches!(first, ExecutionApprovalMutation::Created { .. }));

    // Replay while already WaitingApproval (`claim_token` cleared in DB) with identical metadata succeeds idempotently.
    let replayed = store
        .park_running_job_for_edge_approval(
            &claimed.id,
            "claim-edge-1",
            approval.clone(),
            &request_event,
        )
        .await
        .unwrap();
    assert!(matches!(
        replayed,
        ExecutionApprovalMutation::Existing { .. }
    ));

    // Replay with mutated justification must return Conflict rather than reusing the WaitingApproval fast path.
    let mut conflicting_approval = approval;
    conflicting_approval.justification = "篡改后的审批理由".to_string();
    let mut conflict_event = approval_request_event(&job_input, &conflicting_approval);
    conflict_event.id = format!("{}-conflict", request_event.id);
    let conflict = store
        .park_running_job_for_edge_approval(
            &claimed.id,
            "claim-edge-1",
            conflicting_approval,
            &conflict_event,
        )
        .await
        .unwrap();
    assert!(
        matches!(conflict, ExecutionApprovalMutation::Conflict { .. }),
        "expected Conflict on immutable field mismatch while WaitingApproval, got: {conflict:?}"
    );
}

#[tokio::test]
async fn round8_park_running_job_for_edge_approval_preserves_consumed_single_use_grant_replay() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let job_input = seed_execution_job_input(
        &store,
        "edge-consumed-grant-replay",
        false,
        ExecutionRetrySafety::Idempotent,
    )
    .await;
    let job = store.create_execution_job(job_input.clone()).await.unwrap();
    let claimed = match store
        .claim_execution_job(
            &job.id,
            job.revision,
            "edge-worker-1",
            "claim-edge-1",
            Utc::now() + chrono::Duration::seconds(60),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(claimed) => claimed,
        other => panic!("unexpected claim result: {other:?}"),
    };
    let approval = new_approval_request(&claimed, ApprovalStatus::PendingHuman);
    let request_event = approval_request_event(&job_input, &approval);

    let (parked_job, created_approval) = match store
        .park_running_job_for_edge_approval(
            &claimed.id,
            "claim-edge-1",
            approval.clone(),
            &request_event,
        )
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Created { job, approval } => (job, approval),
        other => panic!("unexpected park result: {other:?}"),
    };

    let mut allowed = created_approval.clone();
    if let ApprovalMutation::Updated(record) = store
        .commit_approval_decision(
            &allowed.id,
            allowed.revision,
            ApprovalResolution::Allow {
                rationale: "allow once".to_string(),
                risk_tags: Vec::new(),
            },
        )
        .await
        .unwrap()
        .mutation
    {
        allowed = record;
    }

    let expected_grant_id = allowed.grant_id.clone().unwrap();
    let consumed_job = match store
        .claim_execution_job_with_grant(
            &parked_job.id,
            parked_job.revision,
            &allowed.id,
            allowed.revision,
            "edge-worker-1",
            "claim-edge-1",
            Utc::now() + chrono::Duration::seconds(60),
        )
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Updated { job, .. } => job,
        other => panic!("unexpected grant consume result: {other:?}"),
    };
    assert_eq!(consumed_job.status, ExecutionJobStatus::Running);
    assert_eq!(
        consumed_job.approval_ref.as_deref(),
        Some(expected_grant_id.as_str())
    );

    // Simulate replay after `requeue_waiting_command` transient failure:
    // re-parking the Running job must NOT reset it to waiting_approval or strip its grant/claim_token.
    let replayed_park = store
        .park_running_job_for_edge_approval(
            &consumed_job.id,
            "claim-edge-1",
            approval,
            &request_event,
        )
        .await
        .unwrap();
    match replayed_park {
        ExecutionApprovalMutation::Existing { job, approval } => {
            assert_eq!(job.status, ExecutionJobStatus::Running);
            assert_eq!(job.claim_token.as_deref(), Some("claim-edge-1"));
            assert_eq!(
                job.approval_ref.as_deref(),
                Some(expected_grant_id.as_str())
            );
            assert!(approval.grant_consumed_at.is_some());
        }
        other => panic!("expected Existing preserving consumed grant, got: {other:?}"),
    }
}

#[tokio::test]
async fn principal_policies_cas_query_plans_and_objective_scope_rebuild() {
    check_principal_policy_upgrade(false).await;
}

#[tokio::test]
async fn guarded_principal_policy_upgrade_preserves_leases_and_reopens() {
    check_principal_policy_upgrade(true).await;
}

async fn check_principal_policy_upgrade(guarded: bool) {
    use crate::memory::{PrincipalPolicyMutation, PrincipalPolicyUpdate};

    let tmp = TempSqliteDb::new().unwrap();
    let path = tmp.path().to_path_buf();
    let store = SqliteStore::new(path.to_string_lossy().as_ref())
        .await
        .unwrap();

    let job = seed_execution_job(
        &store,
        "principal-policy-rebuild",
        false,
        ExecutionRetrySafety::Idempotent,
    )
    .await;
    let owner = "morphz:owner:0123456789abcdef";
    let collab = "morphz:collab:11111111111111111111111111111111";
    for pid in [owner, collab] {
        store
            .ensure_principal(NewPrincipal {
                id: pid.to_string(),
                provider_id: "test".to_string(),
                assurance: "verified".to_string(),
                display_name: None,
            })
            .await
            .unwrap();
    }

    // 1. Custom mode is rejected
    let custom_err = store
        .upsert_principal_policy(
            &job.agent_id,
            owner,
            PrincipalPolicyUpdate {
                permission_mode: Some(Some(crate::permission::PermissionMode::Custom)),
                ..Default::default()
            },
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(
        custom_err.contains("Custom"),
        "unexpected err: {custom_err}"
    );

    // 2. First insert -> revision 1
    let inserted = match store
        .upsert_principal_policy(
            &job.agent_id,
            owner,
            PrincipalPolicyUpdate {
                permission_mode: Some(Some(crate::permission::PermissionMode::FullAccess)),
                expected_revision: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap()
    {
        PrincipalPolicyMutation::Updated(rec) => rec,
        other => panic!("expected Updated, got {other:?}"),
    };
    assert_eq!(inserted.revision, 1);
    assert_eq!(
        inserted.permission_mode,
        Some(crate::permission::PermissionMode::FullAccess)
    );
    assert_eq!(inserted.sandbox_mode, None);

    // 3. Stale CAS revision -> Conflict
    match store
        .upsert_principal_policy(
            &job.agent_id,
            owner,
            PrincipalPolicyUpdate {
                permission_mode: Some(Some(crate::permission::PermissionMode::RequestApproval)),
                expected_revision: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap()
    {
        PrincipalPolicyMutation::Conflict { current } => {
            assert_eq!(current.unwrap().revision, 1);
        }
        other => panic!("expected Conflict, got {other:?}"),
    }

    // 4. Setting sandbox_mode clears permission_mode mutually
    let sandbox_updated = match store
        .upsert_principal_policy(
            &job.agent_id,
            owner,
            PrincipalPolicyUpdate {
                sandbox_mode: Some(Some(crate::permission::SandboxMode::WorkspaceWrite)),
                expected_revision: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap()
    {
        PrincipalPolicyMutation::Updated(rec) => rec,
        other => panic!("expected Updated, got {other:?}"),
    };
    assert_eq!(sandbox_updated.revision, 2);
    assert_eq!(sandbox_updated.permission_mode, None);
    assert_eq!(
        sandbox_updated.sandbox_mode,
        Some(crate::permission::SandboxMode::WorkspaceWrite)
    );

    // 5. Verify EXPLAIN QUERY PLAN uses indexes (no full table SCAN)
    let pk_plan = sqlx::query("EXPLAIN QUERY PLAN SELECT * FROM principal_policies WHERE agent_id = ? AND principal_id = ?")
        .bind(&job.agent_id)
        .bind(owner)
        .fetch_all(&store.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join(" | ");
    assert!(
        pk_plan.contains("SEARCH"),
        "expected indexed PK search, got: {pk_plan}"
    );

    let principal_plan = sqlx::query("EXPLAIN QUERY PLAN SELECT * FROM principal_policies WHERE principal_id = ? ORDER BY agent_id ASC, principal_id ASC LIMIT 50")
        .bind(owner)
        .fetch_all(&store.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join(" | ");
    assert!(
        principal_plan.contains("idx_principal_policies_principal"),
        "expected idx_principal_policies_principal, got: {principal_plan}"
    );

    let lease_plan = sqlx::query("EXPLAIN QUERY PLAN SELECT * FROM capability_leases WHERE principal_id = ? AND scope = 'principal' AND scope_id = ? AND target_id = ? AND status = 'active' AND expires_at > ?")
        .bind(owner)
        .bind(&job.agent_id)
        .bind(&job.target_id)
        .bind("2026-12-20T00:00:00Z")
        .fetch_all(&store.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join(" | ");
    assert!(
        lease_plan.contains("idx_capability_leases_scope"),
        "expected idx_capability_leases_scope, got: {lease_plan}"
    );

    // 6. Legacy capability_leases rebuild preserves existing objective scope_id verbatim
    let expires = Utc::now() + chrono::Duration::hours(1);
    store
        .ensure_capability_lease(NewCapabilityLease {
            id: "lease-obj-preserve".to_string(),
            principal_id: owner.to_string(),
            agent_id: job.agent_id.clone(),
            scope: CapabilityLeaseScope::Objective,
            session_id: job.session_id.clone(),
            thread_id: job.thread_id.clone(),
            scope_id: "obj-preserve-1".to_string(),
            target_id: job.target_id.clone(),
            capabilities: vec!["filesystem.read".to_string()],
            requested: serde_json::json!({ "read_paths": ["/tmp/a"] }),
            policy_digest: "sha256:test".to_string(),
            issued_by_approval_id: None,
            expires_at: expires,
        })
        .await
        .unwrap();

    // Downgrade CHECK constraint to pre-principal schema while keeping scope_id column
    sqlx::raw_sql(
        r#"
        ALTER TABLE capability_leases RENAME TO capability_leases_new;
        CREATE TABLE capability_leases (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            principal_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            scope TEXT NOT NULL DEFAULT 'thread' CHECK(scope IN ('thread', 'objective', 'session')),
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
        INSERT INTO capability_leases SELECT * FROM capability_leases_new;
        DROP TABLE capability_leases_new;
        "#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    if guarded {
        sqlx::query("DROP TABLE principal_policies")
            .execute(&store.pool)
            .await
            .unwrap();
    }
    store.pool.close().await;
    let file = path.to_str().unwrap();
    let rebuilt = if guarded {
        let old = crate::session_io::fence::install_sqlite(&path)
            .await
            .unwrap();
        let first = SqliteStore::new_for_runtime(file, &Default::default(), true)
            .await
            .unwrap();
        first.pool.close().await;
        let current = crate::session_io::fence::sqlite_status(&path)
            .await
            .unwrap();
        assert_eq!(current.protected_tables, old.protected_tables + 1);
        assert_eq!(current.min_writer_version, old.min_writer_version);
        assert!(SqliteStore::new(file).await.is_err());
        SqliteStore::new_for_runtime(file, &Default::default(), true)
            .await
            .unwrap()
    } else {
        SqliteStore::new(file).await.unwrap()
    };
    let preserved = rebuilt
        .get_capability_lease("lease-obj-preserve")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(preserved.scope, CapabilityLeaseScope::Objective);
    assert_eq!(preserved.scope_id, "obj-preserve-1");

    // Verify 'principal' scope now inserts cleanly
    match rebuilt
        .ensure_capability_lease(NewCapabilityLease {
            id: "lease-principal-1".to_string(),
            principal_id: owner.to_string(),
            agent_id: job.agent_id.clone(),
            scope: CapabilityLeaseScope::Principal,
            session_id: job.session_id.clone(),
            thread_id: job.thread_id.clone(),
            scope_id: job.agent_id.clone(),
            target_id: job.target_id.clone(),
            capabilities: vec!["filesystem.read".to_string()],
            requested: serde_json::json!({ "read_paths": ["/tmp/b"] }),
            policy_digest: "sha256:test".to_string(),
            issued_by_approval_id: None,
            expires_at: expires,
        })
        .await
        .unwrap()
    {
        CapabilityLeaseMutation::Created(rec) => {
            assert_eq!(rec.scope, CapabilityLeaseScope::Principal);
            assert_eq!(rec.scope_id, job.agent_id);
        }
        other => panic!("expected Created principal lease, got {other:?}"),
    }
}
