use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn thread_evaluation_policy_migration_serializes_independent_connections() {
    let database = TempSqliteDb::new().unwrap();
    let options = SqliteConnectOptions::new()
        .filename(database.path())
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5));
    let first = SqlitePoolOptions::new()
        .max_connections(2)
        .connect_with(options.clone())
        .await
        .unwrap();
    let second = SqlitePoolOptions::new()
        .max_connections(2)
        .connect_with(options)
        .await
        .unwrap();
    sqlx::query("CREATE TABLE threads (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, model_alias TEXT, reasoning_effort TEXT)")
        .execute(&first).await.unwrap();
    sqlx::query("INSERT INTO threads VALUES ('untouched', 7, 'old-route', 'max')")
        .execute(&first)
        .await
        .unwrap();
    // Make stale metadata deterministic on both independent connections;
    // the full-suite regression used to depend on which idle one was reused.
    for pool in [&first, &second] {
        let mut readers = Vec::new();
        for _ in 0..2 {
            let mut connection = pool.acquire().await.unwrap();
            let row = sqlx::query("SELECT * FROM threads WHERE id = ?")
                .bind("untouched")
                .fetch_one(&mut *connection)
                .await
                .unwrap();
            assert_eq!(row.len(), 4);
            readers.push(connection);
        }
    }
    assert_eq!((first.size(), second.size()), (2, 2));
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let start = |pool: SqlitePool| {
        let barrier = barrier.clone();
        tokio::spawn(async move {
            barrier.wait().await;
            migrate_thread_evaluation_policy_control(&pool).await
        })
    };
    let a = start(first.clone());
    let b = start(second.clone());
    barrier.wait().await;
    for task in [a, b] {
        tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .expect("both migrations must finish")
            .unwrap()
            .unwrap();
    }
    let columns = sqlx::query("PRAGMA table_info(threads)")
        .fetch_all(&first)
        .await
        .unwrap();
    assert_eq!(
        columns
            .iter()
            .filter(|row| row.get::<String, _>("name") == "evaluation_policy_revision")
            .count(),
        1
    );
    let row: (i64, String, String, Option<i64>) = sqlx::query_as(
        "SELECT revision, model_alias, reasoning_effort, evaluation_policy_revision FROM threads WHERE id = 'untouched'")
        .fetch_one(&second).await.unwrap();
    assert_eq!(row, (7, "old-route".into(), "max".into(), None));
    for pool in [&first, &second] {
        let mut readers = Vec::new();
        for _ in 0..2 {
            let mut connection = pool.acquire().await.unwrap();
            let row = sqlx::query("SELECT * FROM threads WHERE id = ?")
                .bind("untouched")
                .fetch_one(&mut *connection)
                .await
                .unwrap();
            assert_eq!(row.len(), 5);
            assert!(row
                .get::<Option<i64>, _>("evaluation_policy_revision")
                .is_none());
            readers.push(connection);
        }
    }
    assert_eq!((first.size(), second.size()), (2, 2));
    first.close().await;
    second.close().await;
}

#[tokio::test]
async fn product_read_pages_sqlite() {
    let file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(file.path().to_str().unwrap())
        .await
        .unwrap();
    crate::memory::product_page::tests::fixture!(sqlx::Sqlite, &store);
    sqlx::query("ANALYZE").execute(&store.pool).await.unwrap();
    for (name, mut query) in crate::memory::product_page::tests::plans!(sqlx::Sqlite) {
        use sqlx::Execute;
        let sql = format!("EXPLAIN QUERY PLAN {}", query.sql());
        let args = query.build().take_arguments().unwrap().unwrap();
        let rows = sqlx::query_with(&sql, args)
            .fetch_all(&store.pool)
            .await
            .unwrap();
        let plan = rows
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        eprintln!("{name}: {plan}");
        if name == "cancel" {
            assert!(plan.contains("idx_product_cancel_session"), "{plan}");
            assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        }
        if matches!(name, "active" | "attempts") {
            assert!(plan.contains("idx_product_active_session"), "{plan}");
        }
        if name == "attempts" {
            assert!(plan.contains("idx_events_activation_topic"), "{plan}");
        }
        if name == "latest_execution_target" {
            assert!(plan.contains("idx_inspection_job_thread"), "{plan}");
            assert!(
                !plan.contains("TEMP B-TREE") && !plan.contains("SCAN j"),
                "{plan}"
            );
        }
        if name == "live_job_route_diagnostics" {
            for table in ["j", "a", "t"] {
                assert!(
                    plan.contains(&format!("SEARCH {table} USING INDEX")),
                    "{plan}"
                );
            }
        }
        assert!(
            !plan.contains("SCAN threads")
                && !plan.contains("SCAN execution_jobs")
                && !plan.contains("SCAN events"),
            "{name}: {plan}"
        );
    }
    crate::memory::product_page::tests::contracts!(sqlx::Sqlite, &store);
}

#[tokio::test]
async fn thread_evaluation_policy_wait_requires_exact_older_request_proof() {
    let database = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(database.path().to_str().unwrap())
        .await
        .unwrap();
    let (_, _, threads) = seed_delivery_fixture(&store, "policy-wait-proof", 1).await;
    let thread = &threads[0];
    store
        .update_thread_evaluation_policy(
            &thread.id,
            thread.revision,
            &crate::model_selection::ModelSelection::default(),
        )
        .await
        .unwrap();
    let policy = store
        .get_thread_evaluation_policy(&thread.id)
        .await
        .unwrap()
        .unwrap();
    let wait = Event::new(
        "policy-wait".into(),
        "Runtime-Orchestrator".into(),
        "agent_call".into(),
        "runtime/provider_wait".into(),
        serde_json::json!({
            "disposition": "provider_wait", "context_id": thread.context_id,
            "session_id": thread.session_id, "thread_id": thread.id,
            "thread_generation": thread.generation, "activation_id": "request-a",
            "provider_resource": "model-provider:old", "thread_evaluation_policy_revision": null,
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let dependency = crate::scheduler::SchedulerDependencyRecord {
        id: "policy-dependency".into(),
        owner_kind: SchedulerDependencyOwnerKind::Thread,
        owner_id: thread.id.clone(),
        owner_generation: thread.generation,
        dependency_kind: SchedulerDependencyKind::Resource,
        dependency_id: "model-provider:old".into(),
        dependency_generation: 1,
        required: true,
        status: SchedulerDependencyStatus::Pending,
        metadata: serde_json::json!({"source":"provider_wait", "wait_event_id":wait.id,
            "activation_id":"request-a"}),
        satisfied_by_event_id: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
        satisfied_at: None,
    };
    assert!(policy.supersedes_provider_wait(&dependency, &wait));
    let mut missing = wait.clone();
    missing.payload.remove("thread_evaluation_policy_revision");
    assert!(!policy.supersedes_provider_wait(&dependency, &missing));
    for revision in [
        serde_json::json!("invalid"),
        serde_json::json!(policy.control_revision.unwrap()),
        serde_json::json!(policy.control_revision.unwrap() + 1),
    ] {
        let mut current = wait.clone();
        current
            .payload
            .insert("thread_evaluation_policy_revision".into(), revision);
        assert!(!policy.supersedes_provider_wait(&dependency, &current));
    }
    for (field, value) in [
        ("thread_id", serde_json::json!("other-thread")),
        (
            "thread_generation",
            serde_json::json!(thread.generation + 1),
        ),
        ("session_id", serde_json::json!("other-session")),
        ("context_id", serde_json::json!("other-context")),
        ("activation_id", serde_json::json!("other-request")),
        ("provider_resource", serde_json::json!("other-provider")),
    ] {
        let mut foreign = wait.clone();
        foreign.payload.insert(field.into(), value);
        assert!(
            !policy.supersedes_provider_wait(&dependency, &foreign),
            "{field}"
        );
    }
    let mut paused = policy.clone();
    paused.thread.control_state = ThreadControlState::Paused;
    assert!(!paused.supersedes_provider_wait(&dependency, &wait));
    let mut settled = dependency.clone();
    settled.status = SchedulerDependencyStatus::Satisfied;
    assert!(!policy.supersedes_provider_wait(&settled, &wait));
    store.pool.close().await;
}

#[tokio::test]
async fn thread_evaluation_policy_upgrade_and_reopen_preserve_old_and_controlled_rows() {
    let database = TempSqliteDb::new().unwrap();
    let path = database.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();
    let (_, session_id, threads) = seed_delivery_fixture(&store, "policy-upgrade", 2).await;
    // This synthetic old row has a task choice but no operator-control
    // marker. Migration must not reinterpret or clear that choice.
    sqlx::query(
        "UPDATE threads SET model_alias = 'old-route', reasoning_effort = 'max' WHERE id = ?",
    )
    .bind(&threads[0].id)
    .execute(&store.pool)
    .await
    .unwrap();
    let before = store.get_thread(&threads[0].id).await.unwrap().unwrap();
    let sibling = store.get_thread(&threads[1].id).await.unwrap().unwrap();
    let session = store.get_session(&session_id).await.unwrap().unwrap();
    let schedule = store
        .ensure_schedule(NewSchedule {
            id: "policy-upgrade-schedule".into(),
            thread_id: before.id.clone(),
            source_turn_id: before.root_turn_id.clone(),
            intent: "TEST retain explicit scheduled high".into(),
            model_alias: None,
            reasoning_effort: Some("high".into()),
            not_before: Some(Utc::now() + chrono::Duration::hours(1)),
            interval_seconds: Some(3600),
            dependency_thread_ids: vec![],
        })
        .await
        .unwrap();
    sqlx::query("ALTER TABLE threads DROP COLUMN evaluation_policy_revision")
        .execute(&store.pool)
        .await
        .unwrap();
    store.pool.close().await;
    drop(store);

    let upgraded = SqliteStore::new(path).await.unwrap();
    let original = upgraded
        .get_thread_evaluation_policy(&before.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(original.thread, before);
    assert_eq!(
        original.control_revision, None,
        "legacy rows must not be marked controlled"
    );
    assert_eq!(
        upgraded.get_thread(&sibling.id).await.unwrap().unwrap(),
        sibling
    );
    assert_eq!(
        upgraded.get_session(&session_id).await.unwrap().unwrap(),
        session
    );
    assert_eq!(
        serde_json::to_value(upgraded.get_schedule(&schedule.id).await.unwrap().unwrap()).unwrap(),
        serde_json::to_value(&schedule).unwrap()
    );
    let cleared = match upgraded
        .update_thread_evaluation_policy(
            &before.id,
            before.revision,
            &crate::model_selection::ModelSelection::default(),
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("expected policy clear: {other:?}"),
    };
    let mut expected = before.clone();
    expected.revision = cleared.revision;
    expected.updated_at = cleared.updated_at;
    expected.model_alias = None;
    expected.reasoning_effort = None;
    assert_eq!(cleared, expected);
    upgraded.pool.close().await;
    drop(upgraded);

    let reopened = SqliteStore::new(path).await.unwrap();
    let persisted = reopened
        .get_thread_evaluation_policy(&before.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted.thread, cleared);
    assert_eq!(persisted.control_revision, Some(cleared.revision));
    assert!(matches!(
        reopened
            .update_thread_evaluation_policy(
                &before.id,
                before.revision,
                &crate::model_selection::ModelSelection {
                    model: Some("stale-route".into()),
                    reasoning_effort: Some("high".into()),
                },
            )
            .await
            .unwrap(),
        ThreadMutation::Conflict { .. }
    ));
    assert_eq!(
        reopened.get_thread(&sibling.id).await.unwrap().unwrap(),
        sibling
    );
    assert_eq!(
        reopened
            .get_thread_evaluation_policy(&sibling.id)
            .await
            .unwrap()
            .unwrap()
            .control_revision,
        None
    );
    assert_eq!(
        serde_json::to_value(reopened.get_schedule(&schedule.id).await.unwrap().unwrap()).unwrap(),
        serde_json::to_value(schedule).unwrap()
    );
    reopened.pool.close().await;
}

#[test]
fn wal_reset_fix_version_gate_matches_upstream_backports() {
    assert!(!sqlite_has_wal_reset_fix("3.46.0"));
    assert!(!sqlite_has_wal_reset_fix("3.51.2"));
    assert!(sqlite_has_wal_reset_fix("3.44.6"));
    assert!(sqlite_has_wal_reset_fix("3.50.7"));
    assert!(sqlite_has_wal_reset_fix("3.51.3"));
    assert!(sqlite_has_wal_reset_fix("3.53.3"));
    assert!(!sqlite_has_wal_reset_fix("invalid"));
}

#[test]
fn wal_page_size_fix_rejects_versions_before_the_security_release() {
    for version in ["3.44.6", "3.50.7", "3.51.3", "3.53.3", "3.53.4", "invalid"] {
        assert!(!sqlite_has_wal_page_size_fix(version), "{version}");
    }
    assert!(sqlite_has_wal_page_size_fix("3.54.0"));
    assert!(sqlite_has_wal_page_size_fix("3.54.1"));
}

#[test]
fn runtime_sqlite_pool_keeps_healthy_connections_until_shutdown() {
    let options = runtime_sqlite_pool_options(8);

    assert_eq!(options.get_max_connections(), 8);
    assert_eq!(options.get_max_lifetime(), None);
    assert_eq!(options.get_idle_timeout(), None);

    let clamped = runtime_sqlite_pool_options(0);
    assert_eq!(clamped.get_max_connections(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn concurrent_node_pairings_wait_out_sqlite_writer_contention() {
    const PAIRING_COUNT: usize = 8;

    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_path_buf();
    let store = Arc::new(
        SqliteStore::new(path.to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    for index in 0..PAIRING_COUNT {
        store
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: format!("pairing-code-{index}"),
                owner_principal_id: "pairing-owner".to_string(),
                expires_at: Utc::now() + chrono::Duration::minutes(1),
            })
            .await
            .unwrap();
    }

    let options = SqliteConnectOptions::new()
        .filename(&path)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::ZERO);
    let mut writer = SqliteConnection::connect_with(&options).await.unwrap();
    writer.execute("BEGIN IMMEDIATE").await.unwrap();

    let barrier = Arc::new(tokio::sync::Barrier::new(PAIRING_COUNT + 1));
    let mut pairings = Vec::with_capacity(PAIRING_COUNT);
    for index in 0..PAIRING_COUNT {
        let store = Arc::clone(&store);
        let barrier = Arc::clone(&barrier);
        pairings.push(tokio::spawn(async move {
            barrier.wait().await;
            store
                .pair_execution_node(node_pairing_request(
                    &format!("pairing-code-{index}"),
                    index,
                ))
                .await
        }));
    }
    barrier.wait().await;

    // Cross the configured five-second SQLite busy timeout. Each request
    // must still be retained by the Store's bounded transaction retry,
    // rather than escaping as a false authentication failure.
    tokio::time::sleep(Duration::from_millis(5_100)).await;
    assert!(
        pairings.iter().all(|pairing| !pairing.is_finished()),
        "all pairing requests must remain pending while contention is transient"
    );
    writer.execute("COMMIT").await.unwrap();

    for pairing in pairings {
        tokio::time::timeout(Duration::from_secs(10), pairing)
            .await
            .expect("pairing should finish after the Writer is released")
            .unwrap()
            .unwrap();
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM execution_nodes")
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        PAIRING_COUNT as i64
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM execution_node_pairing_codes WHERE consumed_at IS NOT NULL",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        PAIRING_COUNT as i64
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn concurrent_redemption_of_one_pairing_code_creates_exactly_one_node() {
    const REDEEMER_COUNT: usize = 8;

    let tmp_file = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp_file.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .create_node_pairing_code(NewNodePairingCode {
            code_hash: "one-shot-pairing-code".to_string(),
            owner_principal_id: "pairing-owner".to_string(),
            expires_at: Utc::now() + chrono::Duration::minutes(1),
        })
        .await
        .unwrap();

    let barrier = Arc::new(tokio::sync::Barrier::new(REDEEMER_COUNT + 1));
    let mut redemptions = Vec::with_capacity(REDEEMER_COUNT);
    for index in 0..REDEEMER_COUNT {
        let store = Arc::clone(&store);
        let barrier = Arc::clone(&barrier);
        redemptions.push(tokio::spawn(async move {
            barrier.wait().await;
            store
                .pair_execution_node(node_pairing_request("one-shot-pairing-code", index))
                .await
        }));
    }
    barrier.wait().await;

    let mut successes = 0;
    let mut already_used = 0;
    for redemption in redemptions {
        match redemption.await.unwrap() {
            Ok(_) => successes += 1,
            Err(error) => {
                let pairing_error = error
                    .downcast_ref::<NodePairingCodeError>()
                    .expect("losing redemption must report the typed one-shot code state");
                assert_eq!(pairing_error.kind, NodePairingCodeErrorKind::Used);
                already_used += 1;
            }
        }
    }
    assert_eq!(successes, 1);
    assert_eq!(already_used, REDEEMER_COUNT - 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM execution_nodes")
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM execution_node_pairing_codes WHERE consumed_at IS NOT NULL",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1
    );
}

#[tokio::test]
async fn linked_sqlite_contains_wal_reset_fix() {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(":memory:")
                .create_if_missing(true),
        )
        .await
        .unwrap();
    let version: String = sqlx::query_scalar("SELECT sqlite_version()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(
        sqlite_has_wal_reset_fix(&version),
        "linked SQLite {version} is vulnerable to the WAL-reset race"
    );
    assert!(
        sqlite_has_wal_page_size_fix(&version),
        "linked SQLite {version} is vulnerable to WAL page-size memory disclosure"
    );
}

#[tokio::test]
async fn work_assignments_are_durable_idempotent_and_terminally_fenced() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "assignment-agent".to_string(),
                title: "Assignment Agent".to_string(),
                root_context_id: "assignment-context".to_string(),
            },
            NewCognitiveContext {
                id: "assignment-context".to_string(),
                agent_id: "assignment-agent".to_string(),
                title: "Assignment Context".to_string(),
            },
            NewSession {
                id: "assignment-session".to_string(),
                agent_id: "assignment-agent".to_string(),
                context_id: "assignment-context".to_string(),
                parent_session_id: None,
                title: "Assignment Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();

    let contract = NewWorkAssignment {
        id: "assignment-local".to_string(),
        kind: "cognitive_coordination/evaluation".to_string(),
        external_id: "assignment-wire".to_string(),
        agent_id: "assignment-agent".to_string(),
        context_id: "assignment-context".to_string(),
        session_id: "assignment-session".to_string(),
        role: "participant".to_string(),
        request_id: Some("request-1".to_string()),
        objective_id: Some("objective-1".to_string()),
        counterparty_id: Some("authority-a".to_string()),
        summary: "Evaluate a proposal".to_string(),
        input: serde_json::json!({"question": "Which proposal is stronger?"}),
        status: WorkAssignmentStatus::Running,
        lease_expires_at: Utc::now() + chrono::Duration::minutes(1),
    };
    let created = store
        .create_work_assignment(contract.clone())
        .await
        .unwrap();
    assert!(created.created);
    assert_eq!(created.record.revision, 1);
    assert_eq!(created.record.status, WorkAssignmentStatus::Running);
    let mut retry_contract = contract;
    retry_contract.lease_expires_at += chrono::Duration::seconds(30);
    let retried = store.create_work_assignment(retry_contract).await.unwrap();
    assert!(!retried.created);
    assert_eq!(
        retried.record.id, created.record.id,
        "retrying the same protocol Assignment must be idempotent",
    );
    assert_eq!(
        retried.record.lease_expires_at, created.record.lease_expires_at,
        "a retry must observe the original execution claim instead of extending it",
    );
    let active = store
        .list_context_work_assignments(
            "assignment-context",
            Some("cognitive_coordination/evaluation"),
            false,
            8,
        )
        .await
        .unwrap();
    assert_eq!(active.len(), 1);

    let completed = match store
        .update_work_assignment(
            &created.record.id,
            WorkAssignmentMutation {
                expected_revision: created.record.revision,
                status: WorkAssignmentStatus::Succeeded,
                output: Some(serde_json::json!({"answer": 42})),
                status_reason: None,
            },
        )
        .await
        .unwrap()
    {
        WorkAssignmentMutationResult::Updated(record) => record,
        other => panic!("unexpected Assignment mutation outcome: {other:?}"),
    };
    assert_eq!(completed.status, WorkAssignmentStatus::Succeeded);
    assert_eq!(completed.output, Some(serde_json::json!({"answer": 42})));
    assert!(store
        .list_context_work_assignments("assignment-context", None, false, 8)
        .await
        .unwrap()
        .is_empty());

    match store
        .update_work_assignment(
            &completed.id,
            WorkAssignmentMutation {
                expected_revision: completed.revision,
                status: WorkAssignmentStatus::Failed,
                output: None,
                status_reason: Some("late failure".to_string()),
            },
        )
        .await
        .unwrap()
    {
        WorkAssignmentMutationResult::Conflict(current) => {
            assert_eq!(current.status, WorkAssignmentStatus::Succeeded);
            assert_eq!(current.output, Some(serde_json::json!({"answer": 42})));
        }
        other => panic!("a terminal Assignment was rewritten: {other:?}"),
    }
}

#[tokio::test]
async fn plan_execution_program_wait_migration_preserves_rows_indexes_and_fence_trigger() {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(":memory:")
                .foreign_keys(false),
        )
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE plan_executions (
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
                'execution_job', 'action_group', 'evaluation'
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
            CHECK((status = 'waiting' AND pending_kind IS NOT NULL AND pending_id IS NOT NULL)
               OR (status <> 'waiting' AND pending_kind IS NULL AND pending_id IS NULL))
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO plan_executions
           (id, activation_id, thread_id, agent_id, context_id, session_id,
            tool_call_id, source_artifact_hash, ir_schema_version,
            program_json, state_json, budget_json, status, pending_kind,
            pending_id, created_at, updated_at)
           VALUES ('legacy-plan', 'activation-1', 'thread-1', 'agent-1',
                   'context-1', 'session-1', 'call-1', 'sha256:legacy', 1,
                   '{}', '{}', '{}', 'waiting', 'action_group', 'group-1',
                   '2026-08-21T00:00:00Z', '2026-08-21T00:00:00Z')"#,
    )
    .execute(&pool)
    .await
    .unwrap();

    migrate_plan_execution_program_wait_kind(&pool)
        .await
        .unwrap();

    let table_sql = sqlx::query_scalar::<_, String>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plan_executions'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(table_sql.contains("'plan_execution'"));
    let preserved = sqlx::query_as::<_, (String, String, String)>(
        "SELECT id, pending_kind, pending_id FROM plan_executions WHERE id = 'legacy-plan'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        preserved,
        (
            "legacy-plan".to_string(),
            "action_group".to_string(),
            "group-1".to_string()
        )
    );

    sqlx::query(
        r#"INSERT INTO plan_executions
           (id, activation_id, thread_id, agent_id, context_id, session_id,
            tool_call_id, source_artifact_hash, ir_schema_version,
            program_json, state_json, budget_json, status, pending_kind,
            pending_id, created_at, updated_at)
           VALUES ('program-parent', 'activation-2', 'thread-2', 'agent-1',
                   'context-1', 'session-1', 'call-2', 'sha256:new', 1,
                   '{}', '{}', '{}', 'waiting', 'plan_execution', 'program-child',
                   '2026-08-21T00:00:00Z', '2026-08-21T00:00:00Z')"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM plan_executions WHERE pending_kind = 'plan_execution'",
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        1
    );

    for name in [
        "idx_plan_executions_queue",
        "idx_plan_executions_context_status",
        "idx_plan_executions_pending",
        "idx_plan_executions_wait_kind",
        "plan_executions_terminal_status_is_irreversible",
    ] {
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM sqlite_master WHERE name = ?",)
                .bind(name)
                .fetch_one(&pool)
                .await
                .unwrap(),
            1,
            "migration must recreate {name}"
        );
    }

    sqlx::query(
        r#"INSERT INTO plan_executions
           (id, activation_id, thread_id, agent_id, context_id, session_id,
            tool_call_id, source_artifact_hash, ir_schema_version,
            program_json, state_json, budget_json, status, created_at, updated_at, finished_at)
           VALUES ('terminal-plan', 'activation-3', 'thread-3', 'agent-1',
                   'context-1', 'session-1', 'call-3', 'sha256:terminal', 1,
                   '{}', '{}', '{}', 'succeeded',
                   '2026-08-21T00:00:00Z', '2026-08-21T00:00:00Z',
                   '2026-08-21T00:00:00Z')"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    assert!(
        sqlx::query("UPDATE plan_executions SET status = 'queued' WHERE id = 'terminal-plan'")
            .execute(&pool)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn fresh_schema_enforces_directory_foreign_keys() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    for (table, column, parent) in [
        ("cognitive_contexts", "agent_id", "agents"),
        ("sessions", "agent_id", "agents"),
        ("sessions", "context_id", "cognitive_contexts"),
        ("sessions", "parent_session_id", "sessions"),
        ("session_mounts", "context_id", "cognitive_contexts"),
        ("delegations", "agent_id", "agents"),
        ("delegations", "parent_context_id", "cognitive_contexts"),
        ("delegations", "parent_session_id", "sessions"),
        ("delegations", "child_context_id", "cognitive_contexts"),
        ("delegations", "child_session_id", "sessions"),
    ] {
        assert!(
            sqlite_has_foreign_key(&store.pool, table, column, parent)
                .await
                .unwrap(),
            "missing SQLite foreign key {table}.{column} -> {parent}"
        );
    }

    let orphan = sqlx::query(
        r#"INSERT INTO cognitive_contexts
           (id, agent_id, title, status, created_at, updated_at)
           VALUES ('orphan-context', 'missing-agent', 'orphan', 'active', 'now', 'now')"#,
    )
    .execute(&store.pool)
    .await;
    assert!(orphan.is_err(), "SQLite accepted an orphan Context route");
}

#[tokio::test]
async fn transient_retention_is_bounded_and_preserves_events() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let now = Utc::now();
    let old =
        (now - chrono::Duration::days(30)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let fresh =
        (now + chrono::Duration::hours(1)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    for event_id in ["retention-old-event", "retention-fresh-event"] {
        sqlx::query(
            r#"INSERT INTO events (id, timestamp, actor, type, topic, payload)
               VALUES (?, ?, 'runtime', 'system', 'runtime/test', '{}')"#,
        )
        .bind(event_id)
        .bind(&old)
        .execute(&store.pool)
        .await
        .unwrap();
    }
    sqlx::query(
        r#"INSERT INTO execution_nodes
           (id, owner_principal_id, name, status, device_key_fingerprint,
            device_public_key, device_token_hash, protocol_version,
            created_at, updated_at)
           VALUES ('retention-node', 'principal', 'node', 'offline',
                   'fingerprint', 'public-key', 'token', 1, ?, ?)"#,
    )
    .bind(&old)
    .bind(&old)
    .execute(&store.pool)
    .await
    .unwrap();
    for (suffix, expires_at) in [("old", old.as_str()), ("fresh", fresh.as_str())] {
        sqlx::query(
            r#"INSERT INTO execution_node_pairing_codes
               (code_hash, owner_principal_id, expires_at, created_at)
               VALUES (?, 'principal', ?, ?)"#,
        )
        .bind(format!("pairing-{suffix}"))
        .bind(expires_at)
        .bind(&old)
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query(
            r#"INSERT INTO execution_node_challenges
               (id, node_id, nonce_hash, expires_at, created_at)
               VALUES (?, 'retention-node', ?, ?, ?)"#,
        )
        .bind(format!("challenge-{suffix}"))
        .bind(format!("nonce-{suffix}"))
        .bind(expires_at)
        .bind(&old)
        .execute(&store.pool)
        .await
        .unwrap();
    }

    let report = store
        .prune_transient_storage(TransientStorageRetention {
            expired_edge_credentials_before: now,
            batch_limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(report.expired_pairing_codes_deleted, 1);
    assert_eq!(report.expired_challenges_deleted, 1);
    for table in ["execution_node_pairing_codes", "execution_node_challenges"] {
        assert_eq!(
            sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {table}"))
                .fetch_one(&store.pool)
                .await
                .unwrap(),
            1,
            "retention must keep the fresh row in {table}"
        );
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM events WHERE id LIKE 'retention-%-event'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        2,
        "transient cleanup must not delete immutable persisted Events"
    );
}

#[tokio::test]
async fn startup_rebuilds_legacy_directory_tables_without_losing_routes() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let mut connection = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(tmp_file.path())
            .create_if_missing(true),
    )
    .await
    .unwrap();
    connection
        .execute(
            r#"CREATE TABLE agents (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
                root_context_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE cognitive_contexts (
                id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL,
                status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                seed_context_id TEXT, seed_context_version INTEGER,
                seed_snapshot_hash TEXT, seed_projection TEXT
            );
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, context_id TEXT NOT NULL,
                parent_session_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_activity_at TEXT NOT NULL
            );
            CREATE TABLE session_mounts (
                session_id TEXT NOT NULL, generation INTEGER NOT NULL,
                context_id TEXT NOT NULL, mount_kind TEXT NOT NULL,
                mounted_at TEXT NOT NULL, unmounted_at TEXT,
                PRIMARY KEY(session_id, generation)
            );
            CREATE TABLE delegations (
                id TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
                parent_context_id TEXT NOT NULL, parent_session_id TEXT NOT NULL,
                child_context_id TEXT NOT NULL, child_session_id TEXT NOT NULL,
                task TEXT NOT NULL, success_when TEXT, context_scope TEXT NOT NULL,
                status TEXT NOT NULL, result_event_id TEXT,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            INSERT INTO agents VALUES (
                'agent', 'Agent', 'active', 'context',
                '2026-08-16T00:00:00Z', '2026-08-16T00:00:00Z'
            );
            INSERT INTO cognitive_contexts
                VALUES ('context', 'agent', 'Context', 'active',
                        '2026-08-16T00:00:00Z', '2026-08-16T00:00:00Z',
                        NULL, NULL, NULL, NULL);
            INSERT INTO sessions
                VALUES ('parent', 'agent', 'context', NULL, 'Parent', 'active',
                        '2026-08-16T00:00:00Z', '2026-08-16T00:00:00Z',
                        '2026-08-16T00:00:00Z');
            INSERT INTO sessions
                VALUES ('child', 'agent', 'context', 'parent', 'Child', 'active',
                        '2026-08-16T00:00:00Z', '2026-08-16T00:00:00Z',
                        '2026-08-16T00:00:00Z');
            INSERT INTO session_mounts
                VALUES ('child', 1, 'context', 'existing_context',
                        '2026-08-16T00:00:00Z', NULL);
            INSERT INTO delegations
                VALUES ('delegation', 'agent', 'context', 'parent', 'context', 'child',
                        'task', NULL, 'scope', 'queued', NULL,
                        '2026-08-16T00:00:00Z', '2026-08-16T00:00:00Z');"#,
        )
        .await
        .unwrap();
    connection.close().await.unwrap();

    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        store
            .get_session("child")
            .await
            .unwrap()
            .unwrap()
            .parent_session_id,
        Some("parent".to_string())
    );
    assert!(store.get_delegation("delegation").await.unwrap().is_some());
    let violations = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&store.pool)
        .await
        .unwrap();
    assert!(violations.is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?",)
            .bind(DIRECTORY_FOREIGN_KEYS_MIGRATION)
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn startup_adds_session_projection_sequence_before_creating_its_index() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(tmp_file.path())
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE session_projections (
            event_id TEXT PRIMARY KEY,
            context_id TEXT NOT NULL,
            session_id TEXT
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let columns = sqlx::query("PRAGMA table_info(session_projections)")
        .fetch_all(&store.pool)
        .await
        .unwrap();
    assert!(columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "event_sequence"));
    let index_exists = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_session_projections_context_session_sequence'",
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert_eq!(index_exists, 1);
}

#[tokio::test]
async fn legacy_sqlite_supervisor_check_is_widened_without_losing_threads() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(tmp_file.path())
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::query("CREATE TABLE sessions (id TEXT PRIMARY KEY)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO sessions (id) VALUES ('legacy-session')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
            agent_id TEXT NOT NULL, context_id TEXT NOT NULL, session_id TEXT NOT NULL,
            initiating_principal_id TEXT, root_turn_id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL CHECK(kind IN ('dialogue_turn', 'execution', 'delivery')),
            status TEXT NOT NULL CHECK(status IN ('open', 'completed', 'failed', 'cancelled')),
            control_state TEXT NOT NULL DEFAULT 'active' CHECK(control_state IN ('active', 'paused')),
            executor_kind TEXT NOT NULL, executor_id TEXT, target_id TEXT,
            lifetime TEXT NOT NULL DEFAULT 'durable' CHECK(lifetime IN ('attached', 'durable', 'disposable')),
            supervisor_kind TEXT NOT NULL DEFAULT 'legacy' CHECK(supervisor_kind IN ('evaluation', 'objective', 'runtime', 'none', 'legacy')),
            supervisor_id TEXT,
            supervision_generation INTEGER NOT NULL DEFAULT 1 CHECK(supervision_generation >= 1),
            origin_evaluation_id TEXT, parent_thread_id TEXT, thread_group_id TEXT,
            completion_contract_json TEXT NOT NULL DEFAULT '{}',
            result_text TEXT, result_event_id TEXT,
            delivery_status TEXT NOT NULL DEFAULT 'none' CHECK(delivery_status IN ('none', 'pending', 'deferred', 'delivered')),
            delivery_event_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO threads
           (id, agent_id, context_id, session_id, root_turn_id, kind, status,
            executor_kind, supervisor_kind, created_at, updated_at)
           VALUES ('legacy-thread', 'agent', 'context', 'legacy-session', 'legacy-root',
                   'execution', 'open', 'self', 'legacy', 'now', 'now')"#,
    )
    .execute(&pool)
    .await
    .unwrap();

    ensure_thread_response_annotations_column(&pool)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT response_annotations FROM threads WHERE id = 'legacy-thread'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        "off"
    );
    sqlx::query("UPDATE threads SET response_annotations = 'on' WHERE id = 'legacy-thread'")
        .execute(&pool)
        .await
        .unwrap();
    migrate_thread_supervisor_kind_domain(&pool).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT response_annotations FROM threads WHERE id = 'legacy-thread'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        "on"
    );

    let table_sql: String = sqlx::query_scalar(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(table_sql.contains("'thread'"));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM threads WHERE id = 'legacy-thread'")
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
    sqlx::query("UPDATE threads SET supervisor_kind = 'thread' WHERE id = 'legacy-thread'")
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn live_legacy_attached_rows_migrate_to_parent_thread_generation() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "attached-migration-context".to_string(),
            agent_id: "attached-migration-agent".to_string(),
            title: "Attached migration".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "attached-migration-session".to_string(),
            agent_id: "attached-migration-agent".to_string(),
            context_id: "attached-migration-context".to_string(),
            parent_session_id: None,
            title: "Attached migration".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let parent = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "attached-migration-parent".to_string(),
            agent_id: "attached-migration-agent".to_string(),
            context_id: "attached-migration-context".to_string(),
            session_id: "attached-migration-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "attached-migration-parent-root".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO threads
           (id, revision, generation, agent_id, context_id, session_id, root_turn_id,
            kind, status, control_state, executor_kind, lifetime, supervisor_kind,
            supervisor_id, supervision_generation, origin_evaluation_id,
            parent_thread_id, thread_group_id, completion_contract_json,
            delivery_status, created_at, updated_at)
           VALUES (?, 1, 1, ?, ?, ?, ?, 'execution', 'open', 'active', 'model',
                   'attached', 'evaluation', ?, 1, ?, ?, ?, '{}', 'none', ?, ?)"#,
    )
    .bind("attached-migration-child")
    .bind("attached-migration-agent")
    .bind("attached-migration-context")
    .bind("attached-migration-session")
    .bind("attached-migration-child-root")
    .bind("finished-origin-activation")
    .bind("finished-origin-activation")
    .bind(&parent.id)
    .bind("attached-migration-group")
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO thread_groups
           (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
            generation, policy, required_count, terminal_count, successful_count,
            status, completion_contract_json, terminal_summary_json, created_at, updated_at)
           VALUES (?, 1, ?, ?, 'evaluation', ?, 1, 'all', 1, 0, 0,
                   'open', '{}', '{}', ?, ?)"#,
    )
    .bind("attached-migration-group")
    .bind("attached-migration-context")
    .bind("attached-migration-session")
    .bind("finished-origin-activation")
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO thread_group_members
           (group_id, thread_id, ordinal, required, status, created_at, updated_at)
           VALUES (?, ?, 0, 1, 'pending', ?, ?)"#,
    )
    .bind("attached-migration-group")
    .bind("attached-migration-child")
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    migrate_attached_supervision_to_parent_threads(&store.pool)
        .await
        .unwrap();

    let child = store
        .get_thread("attached-migration-child")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        child.supervision.supervisor_kind,
        ThreadSupervisorKind::Thread
    );
    assert_eq!(
        child.supervision.supervisor_id.as_deref(),
        Some(parent.id.as_str())
    );
    assert_eq!(child.supervision.generation, parent.generation);
    assert_eq!(
        child.supervision.origin_evaluation_id.as_deref(),
        Some("finished-origin-activation")
    );
    let group = store
        .get_thread_group("attached-migration-group")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(group.supervisor_kind, ThreadSupervisorKind::Thread);
    assert_eq!(group.supervisor_id, parent.id);
    assert_eq!(group.generation, parent.generation);
}

#[tokio::test]
async fn scheduler_dependency_store_is_idempotent_and_generation_fenced() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let dependency = NewSchedulerDependency {
        id: stable_scheduler_dependency_id(
            SchedulerDependencyOwnerKind::Objective,
            "objective-1",
            2,
            SchedulerDependencyKind::ThreadGroup,
            "group-1",
            4,
        ),
        owner_kind: SchedulerDependencyOwnerKind::Objective,
        owner_id: "objective-1".to_string(),
        owner_generation: 2,
        dependency_kind: SchedulerDependencyKind::ThreadGroup,
        dependency_id: "group-1".to_string(),
        dependency_generation: 4,
        required: true,
        metadata: serde_json::json!({"source": "test"}),
    };

    assert!(matches!(
        store
            .register_scheduler_dependency(dependency.clone())
            .await
            .unwrap(),
        SchedulerDependencyMutation::Updated(_)
    ));
    assert!(matches!(
        store
            .register_scheduler_dependency(dependency.clone())
            .await
            .unwrap(),
        SchedulerDependencyMutation::Existing(_)
    ));
    let mut conflicting = dependency.clone();
    conflicting.required = false;
    assert!(matches!(
        store
            .register_scheduler_dependency(conflicting)
            .await
            .unwrap(),
        SchedulerDependencyMutation::Conflict { .. }
    ));

    let mut payload = serde_json::Map::new();
    payload.insert(
        "context_id".to_string(),
        JsonValue::String("context-1".to_string()),
    );
    let satisfaction = Event::new(
        "dependency-satisfied-1".to_string(),
        "Runtime".to_string(),
        "runtime_control".to_string(),
        "runtime/thread_group_terminal".to_string(),
        payload,
    );
    store.append(satisfaction).await.unwrap();

    assert!(matches!(
        store
            .satisfy_scheduler_dependency(&dependency.id, 1, 4, "dependency-satisfied-1")
            .await
            .unwrap(),
        SchedulerDependencyMutation::Conflict { .. }
    ));
    assert!(matches!(
        store
            .satisfy_scheduler_dependency(&dependency.id, 2, 4, "dependency-satisfied-1")
            .await
            .unwrap(),
        SchedulerDependencyMutation::Updated(_)
    ));
    assert!(matches!(
        store
            .satisfy_scheduler_dependency(&dependency.id, 2, 4, "dependency-satisfied-1")
            .await
            .unwrap(),
        SchedulerDependencyMutation::Existing(_)
    ));
}

#[tokio::test]
async fn principal_directory_is_many_to_many_and_survives_restart() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_string_lossy().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    seed_identity_directory(&store).await;
    for id in ["principal:a", "principal:b"] {
        store
            .ensure_principal(NewPrincipal {
                id: id.to_string(),
                provider_id: "test-provider".to_string(),
                assurance: "verified".to_string(),
                display_name: Some("Alice".to_string()),
            })
            .await
            .unwrap();
    }
    store
        .bind_session_principal("identity-session-a1", "principal:a")
        .await
        .unwrap();
    store
        .bind_session_principal("identity-session-a2", "principal:a")
        .await
        .unwrap();
    store
        .bind_session_principal("identity-session-a1", "principal:b")
        .await
        .unwrap();
    store
        .update_session(
            "identity-session-a1",
            SessionUpdate {
                model_alias: Some(Some("principal-route".to_string())),
                reasoning_effort: Some(Some("high".to_string())),
                permission_mode: Some(Some(crate::permission::PermissionMode::FullAccess)),
                default_target_id: Some(Some("edge-principal-route".to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    assert!(store
        .verify_session_principal("identity-session-a2", "principal:a")
        .await
        .unwrap());
    assert!(!store
        .verify_session_principal("identity-session-a2", "principal:b")
        .await
        .unwrap());
    assert_eq!(
        store
            .list_session_principals("identity-session-a1")
            .await
            .unwrap()
            .into_iter()
            .map(|binding| binding.principal_id)
            .collect::<Vec<_>>(),
        ["principal:a", "principal:b"]
    );
    assert_eq!(
        store
            .list_context_principal_bindings("identity-context")
            .await
            .unwrap()
            .len(),
        3
    );
    let listed = store
        .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
            principal_id: Some("principal:a".into()),
            ..Default::default()
        })
        .await
        .unwrap()
        .sessions;
    let listed_a1 = listed
        .iter()
        .find(|session| session.id == "identity-session-a1")
        .unwrap();
    assert_eq!(listed_a1.model_alias.as_deref(), Some("principal-route"));
    assert_eq!(listed_a1.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(
        listed_a1.permission_mode,
        Some(crate::permission::PermissionMode::FullAccess)
    );
    assert_eq!(listed_a1.sandbox_mode, None);
    assert_eq!(
        listed_a1.default_target_id.as_deref(),
        Some("edge-principal-route")
    );
    let mismatch = store
        .ensure_principal(NewPrincipal {
            id: "principal:a".to_string(),
            provider_id: "other-provider".to_string(),
            assurance: "verified".to_string(),
            display_name: None,
        })
        .await
        .unwrap_err();
    assert!(mismatch.to_string().contains("provider"));

    store.pool.close().await;
    let restarted = SqliteStore::new(&path).await.unwrap();
    assert!(restarted
        .verify_session_principal("identity-session-a1", "principal:b")
        .await
        .unwrap());
    let listed_after_restart = restarted
        .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
            principal_id: Some("principal:b".into()),
            ..Default::default()
        })
        .await
        .unwrap()
        .sessions;
    assert_eq!(
        listed_after_restart[0].model_alias.as_deref(),
        Some("principal-route")
    );
    assert_eq!(
        listed_after_restart[0].reasoning_effort.as_deref(),
        Some("high")
    );
    assert_eq!(
        listed_after_restart[0].permission_mode,
        Some(crate::permission::PermissionMode::FullAccess)
    );
    assert_eq!(listed_after_restart[0].sandbox_mode, None);
    assert_eq!(
        listed_after_restart[0].default_target_id.as_deref(),
        Some("edge-principal-route")
    );
    assert_eq!(
        restarted
            .get_principal("principal:a")
            .await
            .unwrap()
            .unwrap()
            .display_name
            .as_deref(),
        Some("Alice")
    );
}

#[tokio::test]
async fn principal_directory_search_matches_identity_fragments_and_is_paginated() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    seed_identity_directory(&store).await;
    for (id, display_name, provider_id) in [
        ("principal:alice", "Alice Example", "github"),
        ("principal:alina", "Alina Example", "google"),
        ("principal:bob", "Bob Example", "github"),
        (
            "o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat",
            "微信用户",
            "yuanbao",
        ),
    ] {
        store
            .ensure_principal(NewPrincipal {
                id: id.to_string(),
                provider_id: provider_id.to_string(),
                assurance: "verified".to_string(),
                display_name: Some(display_name.to_string()),
            })
            .await
            .unwrap();
    }
    store
        .bind_session_principal("identity-session-a1", "principal:alice")
        .await
        .unwrap();
    store
        .bind_session_principal("identity-session-a2", "principal:alice")
        .await
        .unwrap();
    store
        .bind_session_principal("identity-session-a1", "principal:alina")
        .await
        .unwrap();

    let alice = store.search_principals("ALI", None, 20).await.unwrap();
    assert_eq!(
        alice
            .entries
            .iter()
            .map(|entry| entry.principal.id.as_str())
            .collect::<Vec<_>>(),
        ["principal:alice", "principal:alina"]
    );
    assert_eq!(alice.entries[0].session_count, 2);
    assert_eq!(alice.entries[0].active_session_count, 2);
    assert_eq!(alice.entries[0].context_count, 1);
    assert!(alice.entries[0].last_activity_at.is_some());

    let first = store.search_principals("", None, 2).await.unwrap();
    assert_eq!(first.entries.len(), 2);
    assert!(first.next_cursor.is_some());
    let second = store
        .search_principals("", first.next_cursor.as_deref(), 2)
        .await
        .unwrap();
    assert!(!second.entries.is_empty());
    assert!(first.entries.last().unwrap().principal.id < second.entries[0].principal.id);

    let provider = store.search_principals("GITH", None, 20).await.unwrap();
    assert!(provider
        .entries
        .iter()
        .all(|entry| entry.principal.provider_id == "github"));

    let external_id = store.search_principals("wechat", None, 20).await.unwrap();
    assert_eq!(external_id.entries.len(), 1);
    assert_eq!(
        external_id.entries[0].principal.id,
        "o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat"
    );

    let display_name = store.search_principals("微信", None, 20).await.unwrap();
    assert_eq!(display_name.entries.len(), 1);
    assert_eq!(display_name.entries[0].principal.provider_id, "yuanbao");
}

#[tokio::test]
async fn principal_causal_route_is_persistent_and_fences_conflicting_replay() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_string_lossy().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    seed_identity_directory(&store).await;
    let event = Event::new(
        "identity-event-a".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "identity-context",
            "session_id": "identity-session-a1",
            "principal_id": "principal:a",
            "text": "hello"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(event).await.unwrap();
    let sequence = store
        .query(QueryFilter {
            event_id: Some("identity-event-a".to_string()),
            ..Default::default()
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
            id: "identity-thread".to_string(),
            agent_id: "identity-agent".to_string(),
            context_id: "identity-context".to_string(),
            session_id: "identity-session-a1".to_string(),
            initiating_principal_id: Some("principal:a".to_string()),
            root_turn_id: "identity-event-a".to_string(),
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
                id: "identity-signal".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: "identity-event-a".to_string(),
                principal_id: Some("principal:a".to_string()),
                sequence,
                kind: "chat/user_message".to_string(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "identity-activation".to_string(),
                agent_id: "identity-agent".to_string(),
                context_id: "identity-context".to_string(),
                session_id: "identity-session-a1".to_string(),
                initiating_principal_id: Some("principal:a".to_string()),
                trigger_event_id: "identity-event-a".to_string(),
                trigger_sequence: sequence,
                trigger_kind: "chat/user_message".to_string(),
                parent_activation_id: None,
                root_turn_id: "identity-event-a".to_string(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        activation.initiating_principal_id.as_deref(),
        Some("principal:a")
    );

    let conflict = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "identity-thread-conflict".to_string(),
            agent_id: "identity-agent".to_string(),
            context_id: "identity-context".to_string(),
            session_id: "identity-session-a1".to_string(),
            initiating_principal_id: Some("principal:b".to_string()),
            root_turn_id: "identity-event-a".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap_err();
    assert!(conflict.to_string().contains("Principal"));

    store.pool.close().await;
    let restarted = SqliteStore::new(&path).await.unwrap();
    assert_eq!(
        restarted
            .get_thread("identity-thread")
            .await
            .unwrap()
            .unwrap()
            .initiating_principal_id
            .as_deref(),
        Some("principal:a")
    );
    assert_eq!(
        restarted
            .get_thread_activation("identity-activation")
            .await
            .unwrap()
            .unwrap()
            .initiating_principal_id
            .as_deref(),
        Some("principal:a")
    );
    assert_eq!(
        restarted
            .list_activation_signals("identity-activation")
            .await
            .unwrap()[0]
            .principal_id
            .as_deref(),
        Some("principal:a")
    );
}

#[tokio::test]
async fn recall_projection_has_one_logical_and_one_physical_document() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-no-rewrite-context".to_string(),
            agent_id: "recall-agent".to_string(),
            title: "Recall no rewrite".to_string(),
        })
        .await
        .unwrap();
    store
        .append(Event::new(
            "recall-no-rewrite-event".to_string(),
            "User".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "recall-no-rewrite-context",
                "session_id": "recall-no-rewrite-session",
                "text": "短消息不应重复删除并重建相同的 Recall 分块"
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();

    let batch = store
        .project_recall_outbox_batch("recall-no-rewrite-worker", 8)
        .await
        .unwrap();
    assert_eq!(batch.projected, 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_documents WHERE document_id = 'recall-no-rewrite-event'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM recall_documents_fts")
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1,
        "one logical Recall document must have exactly one FTS row"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recall_document_chunks'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        0,
        "the temporary chunk projection must not exist in a new database"
    );
}

#[tokio::test]
async fn recall_upgrade_reindexes_only_readable_assistant_evidence_without_revival() {
    let tmp = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-context".into(),
            agent_id: "recall-agent".into(),
            title: "Recall".into(),
        })
        .await
        .unwrap();
    let event = Event::new(
        "old-call".into(), "Agent-Morphz".into(), crate::event::TYPE_AGENT_CALL.into(),
        "chat/assistant_call".into(),
        serde_json::json!({
            "context_id": "recall-context", "session_id": "recall-session",
            "text": "actualmessage",
            "tool_calls":[{"id":"call", "type":"function","function":{"name":"read","arguments":"realargument"}}],
            "prompt_cache_transport_seed":{"prompt":"internalcopy"},
            "prompt_cache_lineage_step":{"delta":"internalcopy"}
        }).as_object().unwrap().clone()
    );
    store.append(event).await.unwrap();
    assert_eq!(
        store
            .project_recall_outbox_batch("index", 8)
            .await
            .unwrap()
            .projected,
        1
    );
    sqlx::query("UPDATE recall_documents SET retired=1,searchable_text='staleshadow',preview='staleshadow',state_hash='old' WHERE document_id='old-call'")
        .execute(&store.pool).await.unwrap();
    assert_eq!(
        store
            .search_recall_documents("recall-context", "staleshadow", 10)
            .await
            .unwrap()
            .len(),
        1
    );
    sqlx::query(
        "DELETE FROM schema_migrations WHERE version='20261224_01_readable_assistant_calls'",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    reindex_readable_assistant_calls(&store.pool).await.unwrap();
    assert!(store
        .search_recall_documents("recall-context", "staleshadow", 10)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .project_recall_outbox_batch("index", 8)
            .await
            .unwrap()
            .projected,
        1
    );
    for text in ["staleshadow", "internalcopy"] {
        assert!(store
            .search_recall_documents("recall-context", text, 10)
            .await
            .unwrap()
            .is_empty());
    }
    for text in ["actualmessage", "realargument"] {
        let hits = store
            .search_recall_documents("recall-context", text, 10)
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].retired);
    }
    assert_eq!(sqlx::query_scalar::<_,String>("SELECT json_extract(payload,'$.prompt_cache_transport_seed.prompt') FROM events WHERE id='old-call'").fetch_one(&store.pool).await.unwrap(),"internalcopy");
    reindex_readable_assistant_calls(&store.pool).await.unwrap();
    assert_eq!(
        store
            .project_recall_outbox_batch("index", 8)
            .await
            .unwrap()
            .projected,
        0
    );
}

#[tokio::test]
async fn recall_projection_indexes_chinese_events_frames_and_nfkc() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-context".to_string(),
            agent_id: "recall-agent".to_string(),
            title: "Recall Context".to_string(),
        })
        .await
        .unwrap();

    let event = Event::new(
        "recall-event".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "recall-context",
            "session_id": "recall-session",
            "text": "阳光电源需要检查沙箱权限审批"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(event).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_documents WHERE document_kind = 'event'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        0,
        "Event append must not synchronously maintain the lexical projection"
    );
    let batch = store
        .project_recall_outbox_batch("sqlite-recall-test", 8)
        .await
        .unwrap();
    assert_eq!(batch.projected, 1);
    let frame = RecallDocument {
        context_id: "recall-context".to_string(),
        document_kind: RecallDocumentKind::Frame,
        document_id: "memory/rust-sandbox".to_string(),
        revision: 3,
        // Must go through the same segmenter as the write path; a document
        // tokenized any other way silently stops matching queries.
        searchable_text: crate::memory::segment_recall_text(
            "memory/rust-sandbox Rust 沙箱 权限申请",
        ),
        legacy_searchable_chunks: Vec::new(),
        preview: "Rust 沙箱权限经验".to_string(),
        retired: true,
        updated_sequence: 7,
        state_hash: "frame-hash".to_string(),
    };
    let deployment_frame = RecallDocument {
        context_id: "recall-context".to_string(),
        document_kind: RecallDocumentKind::Frame,
        document_id: "memory/shared-deployment".to_string(),
        revision: 1,
        searchable_text: crate::memory::segment_recall_text(
            "三个产品部署到同一个物理节点，共享服务器资源",
        ),
        legacy_searchable_chunks: Vec::new(),
        preview: "三个产品共享物理部署节点".to_string(),
        retired: false,
        updated_sequence: 8,
        state_hash: "deployment-hash".to_string(),
    };
    let weak_frame = RecallDocument {
        context_id: "recall-context".to_string(),
        document_kind: RecallDocumentKind::Frame,
        document_id: "memory/server-only".to_string(),
        revision: 1,
        searchable_text: crate::memory::segment_recall_text("服务器健康检查"),
        legacy_searchable_chunks: Vec::new(),
        preview: "服务器健康检查".to_string(),
        retired: false,
        updated_sequence: 9,
        state_hash: "server-hash".to_string(),
    };
    let mut documents = vec![frame, deployment_frame, weak_frame];
    let event_document = sqlx::query(
        "SELECT context_id, document_kind, document_id, revision, searchable_text, preview, retired, updated_sequence, state_hash FROM recall_documents WHERE document_kind = 'event'",
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();
    documents.push(RecallDocument {
        context_id: event_document.get("context_id"),
        document_kind: RecallDocumentKind::Event,
        document_id: event_document.get("document_id"),
        revision: u64::try_from(event_document.get::<i64, _>("revision")).unwrap(),
        searchable_text: event_document.get("searchable_text"),
        legacy_searchable_chunks: Vec::new(),
        preview: event_document.get("preview"),
        retired: event_document.get::<i64, _>("retired") != 0,
        updated_sequence: u64::try_from(event_document.get::<i64, _>("updated_sequence")).unwrap(),
        state_hash: event_document.get("state_hash"),
    });
    store
        .replace_recall_documents("recall-context", &documents)
        .await
        .unwrap();

    let chinese = store
        .search_recall_documents(
            "recall-context",
            &crate::memory::normalize_recall_text("权限审批"),
            10,
        )
        .await
        .unwrap();
    assert!(chinese.iter().any(|hit| hit.document_id == "recall-event"));
    let mixed = store
        .search_recall_documents(
            "recall-context",
            &crate::memory::normalize_recall_text("Ｒｕｓｔ 沙箱"),
            10,
        )
        .await
        .unwrap();
    assert_eq!(mixed[0].document_id, "memory/rust-sandbox");
    assert!(mixed[0].retired);
    // A two-character Chinese word is the most common word form in the
    // language and must be an ordinary indexed term, not a lookup that
    // silently returns nothing.
    let short = store
        .search_recall_documents("recall-context", "权限", 10)
        .await
        .unwrap();
    assert!(
        short.iter().any(|hit| hit.document_id == "recall-event"),
        "two-character Chinese query must stay searchable: {short:?}"
    );
    // Default Recall is broad rather than an implicit all-terms contract:
    // a useful document may omit several paraphrase terms. Coverage
    // ranking still removes a document that only shares one generic word.
    let broad = store
        .search_recall_documents(
            "recall-context",
            "三个产品 部署 节点 服务器 一起部署 统一部署",
            10,
        )
        .await
        .unwrap();
    assert_eq!(broad[0].document_id, "memory/shared-deployment");
    assert!(
        broad
            .iter()
            .all(|hit| hit.document_id != "memory/server-only"),
        "one generic term must not outrank meaningful coverage: {broad:?}"
    );
    let exact_id = store
        .search_recall_documents("recall-context", "memory/rust-sandbox", 1)
        .await
        .unwrap();
    assert_eq!(exact_id[0].document_id, "memory/rust-sandbox");

    // A quoted query narrows to an adjacent phrase. `沙箱` is adjacent in the Frame (`source-language: allow-non-english-example`),
    // while these terms never neighbour each other.
    let phrase_hit = store
        .search_recall_documents("recall-context", "\"沙箱\"", 10)
        .await
        .unwrap();
    assert!(phrase_hit
        .iter()
        .any(|hit| hit.document_id == "memory/rust-sandbox"));
    let phrase_miss = store
        .search_recall_documents("recall-context", "\"权限 沙箱\"", 10)
        .await
        .unwrap();
    assert!(
        phrase_miss.is_empty(),
        "phrase query must require adjacency: {phrase_miss:?}"
    );
    let audit = store.inspect_recall_index("recall-context").await.unwrap();
    assert_eq!(audit.event_documents, 1);
    assert_eq!(audit.frame_documents, 3);
}

#[tokio::test]
async fn recall_indexes_long_event_suffix_and_pages_an_authoritative_time_range() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-time-context".to_string(),
            agent_id: "recall-agent".to_string(),
            title: "Recall time Context".to_string(),
        })
        .await
        .unwrap();

    let timestamps = [
        "2026-08-04T09:00:00Z",
        "2026-08-04T10:00:00Z",
        "2026-08-04T11:00:00Z",
    ];
    for (index, timestamp) in timestamps.into_iter().enumerate() {
        let text = if index == 0 {
            format!(
                "{} 终点火炬只存在于旧上限之后",
                "普通历史内容 ".repeat(5_000)
            )
        } else {
            format!("时间范围事件 {index}")
        };
        let mut event = Event::new(
            format!("recall-time-event-{index}"),
            "User".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "recall-time-context",
                "session_id": "recall-time-session",
                "text": text,
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        event.timestamp = chrono::DateTime::parse_from_rfc3339(timestamp)
            .unwrap()
            .with_timezone(&Utc);
        store.append(event).await.unwrap();
    }
    let projected = store
        .project_recall_outbox_batch("recall-time-worker", 8)
        .await
        .unwrap();
    assert_eq!(projected.projected, 3);
    assert!(
        sqlx::query_scalar::<_, i64>(
            "SELECT length(searchable_text) FROM recall_documents WHERE document_id = 'recall-time-event-0'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap()
            > 16 * 1024,
        "the complete long document, not a 16K prefix, must be persisted"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM recall_documents_fts")
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        3,
        "long documents must still occupy one FTS row each"
    );

    let suffix = store
        .search_recall_documents("recall-time-context", "终点火炬", 10)
        .await
        .unwrap();
    assert_eq!(suffix.len(), 1);
    assert_eq!(suffix[0].document_id, "recall-time-event-0");
    assert!(
        suffix[0].preview.contains("终点") && suffix[0].preview.contains("火炬"),
        "a whole-document hit must return a bounded preview around the suffix match: {:?}",
        suffix[0].preview
    );

    let start_time = chrono::DateTime::parse_from_rfc3339("2026-08-04T09:30:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let end_time = chrono::DateTime::parse_from_rfc3339("2026-08-04T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let first = store
        .query_recall_documents(RecallDocumentSearchRequest {
            context_id: "recall-time-context".to_string(),
            normalized_query: None,
            start_time: Some(start_time),
            end_time: Some(end_time),
            before_sequence: None,
            through_sequence: None,
            through_mind_version: None,
            event_visibility_snapshot: None,
            excluded_event_ids: Vec::new(),
            excluded_frame_ids: Vec::new(),
            limit: 1,
        })
        .await
        .unwrap();
    assert_eq!(first[0].document_id, "recall-time-event-2");
    assert_eq!(
        first[0].occurred_at.unwrap().to_rfc3339(),
        "2026-08-04T11:00:00+00:00"
    );

    let non_resident_first = store
        .query_recall_documents(RecallDocumentSearchRequest {
            context_id: "recall-time-context".to_string(),
            normalized_query: None,
            start_time: Some(start_time),
            end_time: Some(end_time),
            before_sequence: None,
            through_sequence: None,
            through_mind_version: None,
            event_visibility_snapshot: None,
            excluded_event_ids: vec!["recall-time-event-2".to_string()],
            excluded_frame_ids: Vec::new(),
            limit: 1,
        })
        .await
        .unwrap();
    assert_eq!(
        non_resident_first[0].document_id, "recall-time-event-1",
        "resident exclusion must happen inside SQL before LIMIT"
    );

    let second = store
        .query_recall_documents(RecallDocumentSearchRequest {
            context_id: "recall-time-context".to_string(),
            normalized_query: None,
            start_time: Some(start_time),
            end_time: Some(end_time),
            before_sequence: Some(first[0].updated_sequence),
            through_sequence: None,
            through_mind_version: None,
            event_visibility_snapshot: None,
            excluded_event_ids: Vec::new(),
            excluded_frame_ids: Vec::new(),
            limit: 1,
        })
        .await
        .unwrap();
    assert_eq!(second[0].document_id, "recall-time-event-1");

    let combined = store
        .query_recall_documents(RecallDocumentSearchRequest {
            context_id: "recall-time-context".to_string(),
            normalized_query: Some("时间范围事件".to_string()),
            start_time: Some(start_time),
            end_time: Some(
                chrono::DateTime::parse_from_rfc3339("2026-08-04T11:00:00Z")
                    .unwrap()
                    .with_timezone(&Utc),
            ),
            before_sequence: None,
            through_sequence: None,
            through_mind_version: None,
            event_visibility_snapshot: None,
            excluded_event_ids: Vec::new(),
            excluded_frame_ids: Vec::new(),
            limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(combined.len(), 1, "end_time 必须是排他的");
    assert_eq!(combined[0].document_id, "recall-time-event-1");

    let frame_documents = [
        ("active-frame", false, 2_u64),
        ("retired-frame", true, 1_u64),
    ]
    .into_iter()
    .map(|(id, retired, sequence)| RecallDocument {
        context_id: "recall-time-context".to_string(),
        document_kind: RecallDocumentKind::Frame,
        document_id: id.to_string(),
        revision: 1,
        searchable_text: crate::memory::segment_recall_text(&format!("{id} 共享认知证据")),
        legacy_searchable_chunks: Vec::new(),
        preview: format!("{id} 共享认知证据"),
        retired,
        updated_sequence: sequence,
        state_hash: format!("hash-{id}"),
    })
    .collect::<Vec<_>>();
    store
        .replace_recall_documents("recall-time-context", &frame_documents)
        .await
        .unwrap();
    let non_resident_frames = store
        .query_recall_documents(RecallDocumentSearchRequest {
            context_id: "recall-time-context".to_string(),
            normalized_query: Some(crate::memory::normalize_recall_text("共享认知")),
            start_time: None,
            end_time: None,
            before_sequence: None,
            through_sequence: None,
            through_mind_version: None,
            event_visibility_snapshot: None,
            excluded_event_ids: Vec::new(),
            excluded_frame_ids: vec!["active-frame".to_string()],
            limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(non_resident_frames.len(), 1);
    assert_eq!(non_resident_frames[0].document_id, "retired-frame");
    assert!(non_resident_frames[0].retired);
}

#[tokio::test]
async fn recall_rebuild_waits_for_writer_and_preserves_newer_outbox() {
    let db = TempSqliteDb::new().unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-rebuild-lock".into(),
            agent_id: "recall-rebuild-agent".into(),
            title: "Recall lock test".into(),
        })
        .await
        .unwrap();
    let mut writer = store.begin_context_write_transaction().await.unwrap();
    let new_document = RecallDocument {
        context_id: "recall-rebuild-lock".into(),
        document_kind: RecallDocumentKind::Frame,
        document_id: "newer-fact".into(),
        revision: 10,
        searchable_text: "newer durable fact".into(),
        legacy_searchable_chunks: vec![],
        preview: "newer durable fact".into(),
        retired: false,
        updated_sequence: 10,
        state_hash: "newer-fact".into(),
    };
    enqueue_recall_document_in_transaction(&mut writer, &new_document)
        .await
        .unwrap();
    let mut rebuild = Box::pin(store.replace_recall_documents("recall-rebuild-lock", &[]));
    assert!(
        tokio::time::timeout(Duration::from_millis(40), rebuild.as_mut())
            .await
            .is_err()
    );
    writer.commit().await.unwrap();
    tokio::time::timeout(Duration::from_secs(4), rebuild)
        .await
        .unwrap()
        .unwrap();
    store
        .project_recall_outbox_batch("rebuild-lock-fixture", 8)
        .await
        .unwrap();
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT document_id FROM recall_documents WHERE context_id = 'recall-rebuild-lock'",
    )
    .fetch_all(&store.pool)
    .await
    .unwrap();
    assert_eq!(ids, ["newer-fact"]);
}

#[tokio::test]
async fn recall_whole_document_migration_collapses_chunks_and_reprojects_events() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-migration-context".to_string(),
            agent_id: "recall-agent".to_string(),
            title: "Recall migration".to_string(),
        })
        .await
        .unwrap();
    store
        .append(Event::new(
            "recall-migration-event".to_string(),
            "User".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "recall-migration-context",
                "session_id": "recall-migration-session",
                "text": format!(
                    "{} 迁移后缀证据",
                    "旧索引前缀 ".repeat(5_000)
                ),
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();
    store
        .project_recall_outbox_batch("recall-migration-initial", 8)
        .await
        .unwrap();
    let frame_body = format!(
        "(note \"{} 帧尾部不可丢失\")",
        "完整认知帧内容 ".repeat(5_000)
    );
    let mind = crate::orchestrator::context::MindState {
        version: 9,
        frames: vec![crate::orchestrator::context::ContextFrame {
            id: "memory/migration-frame".to_string(),
            body: frame_body,
            sources: Vec::new(),
            provenance: Default::default(),
            revision: 1,
            created_version: 9,
            updated_version: 9,
        }],
        ..Default::default()
    };
    store
        .initialize_context_state(
            "recall-migration-context",
            &mind,
            &crate::context_store::context_state_commitment(&mind).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();

    // Simulate the temporary chunked schema after its Event backfill. The
    // second row repeats the last two terms from the first row.
    sqlx::query(
        r#"DROP TRIGGER recall_documents_ai;
           DROP TRIGGER recall_documents_ad;
           DROP TRIGGER recall_documents_au;
           DROP TABLE recall_documents_fts;
           CREATE TABLE recall_document_chunks (
             context_id TEXT NOT NULL,
             document_kind TEXT NOT NULL,
             document_id TEXT NOT NULL,
             chunk_index INTEGER NOT NULL,
             searchable_text TEXT NOT NULL,
             PRIMARY KEY(context_id, document_kind, document_id, chunk_index)
           );
           INSERT INTO recall_document_chunks VALUES
             ('recall-migration-context', 'event', 'recall-migration-event', 0,
              'alpha beta gamma'),
             ('recall-migration-context', 'event', 'recall-migration-event', 1,
              'beta gamma 迁移 后缀 证据');
           UPDATE recall_documents
           SET searchable_text = 'alpha beta gamma', state_hash = 'legacy-chunk-hash'
           WHERE document_id = 'recall-migration-event';"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query("DELETE FROM recall_projection_outbox")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION)
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(RECALL_WHOLE_DOCUMENT_EVENT_BACKFILL_MIGRATION)
        .execute(&store.pool)
        .await
        .unwrap();
    store.pool.close().await;

    let restarted = SqliteStore::new(&path).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT searchable_text FROM recall_documents WHERE document_id = 'recall-migration-event'",
        )
        .fetch_one(&restarted.pool)
        .await
        .unwrap(),
        "alpha beta gamma 迁移 后缀 证据"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recall_document_chunks'",
        )
        .fetch_one(&restarted.pool)
        .await
        .unwrap(),
        0
    );
    let migrated_suffix = restarted
        .search_recall_documents("recall-migration-context", "迁移后缀证据", 8)
        .await
        .unwrap();
    assert_eq!(migrated_suffix[0].document_id, "recall-migration-event");
    let frame_suffix = restarted
        .search_recall_documents("recall-migration-context", "帧尾部不可丢失", 8)
        .await
        .unwrap();
    assert_eq!(frame_suffix[0].document_id, "memory/migration-frame");
    assert!(
        sqlx::query_scalar::<_, i64>(
            "SELECT length(searchable_text) FROM recall_documents WHERE document_id = 'memory/migration-frame'",
        )
        .fetch_one(&restarted.pool)
        .await
        .unwrap()
            > 16 * 1024
    );
    let pending = sqlx::query_scalar::<_, i64>(
        r#"SELECT COUNT(*) FROM recall_projection_outbox
           WHERE document_id = 'recall-migration-event' AND status = 'pending'"#,
    )
    .fetch_one(&restarted.pool)
    .await
    .unwrap();
    assert_eq!(pending, 1);
    restarted
        .project_recall_outbox_batch("recall-migration-rebuild", 8)
        .await
        .unwrap();
    let suffix = restarted
        .search_recall_documents("recall-migration-context", "迁移后缀证据", 8)
        .await
        .unwrap();
    assert_eq!(suffix[0].document_id, "recall-migration-event");
}

#[tokio::test]
async fn recall_fts_tracks_whole_document_text_without_metadata_rewrites() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO recall_documents
           (context_id, document_kind, document_id, revision, searchable_text,
            preview, retired, updated_sequence, state_hash)
           VALUES ('trigger-context', 'frame', 'trigger-frame', 1,
                   '原始 可检索 文本', '原始预览', 0, 1, 'hash-1')"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_documents_fts WHERE recall_documents_fts MATCH '原始'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1
    );

    sqlx::query(
        r#"UPDATE recall_documents
           SET revision = 2, preview = '更新预览', retired = 1,
               updated_sequence = 2, state_hash = 'hash-2'
           WHERE context_id = 'trigger-context' AND document_id = 'trigger-frame'"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_documents_fts WHERE recall_documents_fts MATCH '原始'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1,
        "metadata-only updates must leave the indexed text untouched"
    );

    sqlx::query(
        r#"UPDATE recall_documents SET searchable_text = '更新 可检索 文本'
           WHERE context_id = 'trigger-context' AND document_id = 'trigger-frame'"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_documents_fts WHERE recall_documents_fts MATCH '原始'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_documents_fts WHERE recall_documents_fts MATCH '更新'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1,
        "searchable text updates must replace the whole-document FTS entry"
    );
}

#[tokio::test]
async fn event_topic_query_uses_context_topic_time_index() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let rows = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT rowid, id, timestamp FROM events
           WHERE context_id = ? AND topic = ?
           ORDER BY timestamp DESC, rowid DESC"#,
    )
    .bind("index-context")
    .bind("runtime/attention_acknowledged")
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_events_context_topic_time"),
        "unexpected query plan: {plan}"
    );
}

#[tokio::test]
async fn thread_projection_dependencies_seek_current_edges_and_keep_group_diagnostics() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    sqlx::query(r#"WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000)
        INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,metadata_json,created_at,updated_at)
        SELECT 'history-'||n,'thread','selected',1,'resource','history-'||n,1,TRUE,'satisfied','{}','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z' FROM counter"#).execute(&store.pool).await.unwrap();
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
        let mut query=sqlx::QueryBuilder::<sqlx::Sqlite>::new("INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,created_at,updated_at) ");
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

    let pair = [("selected".into(), 2_i64)];
    let builder = sqlite_thread_projection_dependencies_query(&pair);
    let plan = sqlx::query(&format!("EXPLAIN QUERY PLAN {}", builder.sql()))
        .bind("selected")
        .bind(2_i64)
        .fetch_all(&store.pool)
        .await
        .unwrap()
        .iter()
        .map(|r| r.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_scheduler_dependencies_owner")
            && plan.contains("idx_scheduler_thread_pending_projection"),
        "{plan}"
    );
    assert!(
        !plan.contains("SCAN d ") && !plan.contains("SCAN scheduler_dependencies"),
        "{plan}"
    );
}

#[tokio::test]
async fn thread_event_sources_seek_each_topic_before_limit() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    sqlx::query(r#"WITH RECURSIVE counter(n) AS (
        SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n < 8000
      ) INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,thread_id,payload)
      SELECT 'source-'||n, CASE WHEN n%2=0 THEN '2026-01-01T00:00:00Z' ELSE '2026-12-01T00:00:00Z' END,
        'TEST', CASE WHEN n%13=0 THEN 'other-type' ELSE 'runtime_control' END,
        CASE WHEN n%17=0 THEN 'other-topic' WHEN n%3=0 THEN 'topic-999' ELSE 'topic-000' END,
        CASE WHEN n%11=0 THEN 'foreign-context' ELSE 'source-context' END, 'source-session',
        CASE WHEN n%2=0 THEN 'thread-a' ELSE 'thread-b' END,
        json_object('text', replace(hex(zeroblob(512)),'0','前')) FROM counter"#)
        .execute(&store.pool).await.unwrap();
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
    for parity in [0, 1] {
        expected.extend(
            (1..=8000)
                .rev()
                .filter(|n| n % 2 == parity && n % 11 != 0 && n % 13 != 0 && n % 17 != 0)
                .take(7),
        );
    }
    expected.sort_unstable();
    assert_eq!(
        events
            .iter()
            .map(|event| event.id.clone())
            .collect::<Vec<_>>(),
        expected
            .iter()
            .map(|n| format!("source-{n}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        events.len(),
        14,
        "the limit is per Thread, not per topic or pair batch"
    );
    assert!(store
        .list_thread_event_sources("source-context", &[], "runtime_control", &topics, 7)
        .await
        .unwrap()
        .is_empty());
    assert!(store
        .list_thread_event_sources("source-context", &ids, "runtime_control", &[], 7)
        .await
        .unwrap()
        .is_empty());

    let pair = [("thread-a".into(), "topic-000".into())];
    let builder = sqlite_thread_source_query("source-context", &pair, "runtime_control", 7);
    let explain = format!("EXPLAIN QUERY PLAN {}", builder.sql());
    let rows = sqlx::query(&explain)
        .bind("thread-a")
        .bind("topic-000")
        .bind("source-context")
        .bind("runtime_control")
        .bind(7_i64)
        .fetch_all(&store.pool)
        .await
        .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_events_context_thread_type_topic"),
        "{plan}"
    );
    assert!(
        plan.contains("SEARCH e USING INTEGER PRIMARY KEY"),
        "{plan}"
    );
    assert!(
        !plan.contains("SCAN events") && !plan.contains("SCAN e ") && !plan.contains("TEMP B-TREE"),
        "{plan}"
    );
    assert!(
        !builder.sql().contains("ROW_NUMBER"),
        "a rank after an unbounded historical sort is not a bounded tail"
    );
}

#[tokio::test]
async fn activation_reasoning_recovery_uses_activation_topic_index() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let filter = QueryFilter {
        activation_id: Some("index-activation".into()),
        ..Default::default()
    };
    let query = format!(
        r#"EXPLAIN QUERY PLAN
           SELECT rowid, id, timestamp FROM {}
           WHERE context_id = ? AND session_id = ? AND activation_id = ?
             AND topic IN (?, ?) AND rowid > ?
           ORDER BY rowid ASC"#,
        sqlite_event_query_source(&filter)
    );
    let rows = sqlx::query(&query)
        .bind("index-context")
        .bind("index-session")
        .bind("index-activation")
        .bind("runtime/model_reasoning_summary")
        .bind("runtime/reasoning_continuation")
        .bind(0_i64)
        .fetch_all(&store.pool)
        .await
        .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_events_activation_topic"),
        "unexpected query plan: {plan}"
    );
    assert!(!plan.contains("SCAN events"), "unexpected scan: {plan}");
    assert!(
        !plan.contains("idx_events_session_sequence"),
        "Session-wide recovery: {plan}"
    );
    assert_eq!(sqlite_event_query_source(&QueryFilter::default()), "events");
    assert_eq!(
        sqlite_event_query_source(&QueryFilter {
            event_id: Some("exact-event".into()),
            ..filter.clone()
        }),
        "events INDEXED BY sqlite_autoindex_events_1",
        "exact event lookup must retain its primary-key path"
    );
}

#[tokio::test]
async fn exact_event_points_bound_vm_work_with_missing_roots_and_retained_history() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let tmp_file = TempSqliteDb::new().unwrap();
    // One owned connection lets the instruction budget observe the actual
    // EventStore::query implementation, rather than a hand-written SQL copy.
    let store = SqliteStore::new_with_config(
        tmp_file.path().to_str().unwrap(),
        &SqliteStorageConfig {
            max_connections: 1,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    sqlx::query(r#"WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<20000)
        INSERT INTO events(id,timestamp,actor,type,topic,context_id,payload)
        SELECT 'retained-point-noise-'||n,'2026-11-01T00:00:00Z','fixture','fixture','fixture/noise','point-context','{}' FROM counter"#)
        .execute(&store.pool).await.unwrap();
    for (id, context, seconds) in [
        ("point-later", "point-context", 2),
        ("point-first", "point-context", 1),
        ("point-same-clock", "point-context", 1),
        ("point-foreign", "foreign-context", 3),
    ] {
        let mut event = Event::new(
            id.into(),
            "fixture".into(),
            "fixture".into(),
            "fixture/point".into(),
            [("context_id".into(), serde_json::json!(context))]
                .into_iter()
                .collect(),
        );
        event.timestamp = "2026-01-01T00:00:00Z".parse::<DateTime<Utc>>().unwrap()
            + chrono::Duration::seconds(seconds);
        store.append(event).await.unwrap();
    }
    let mut ids = (0..46)
        .map(|n| format!("missing-synthetic-root-{n}"))
        .collect::<Vec<_>>();
    ids.extend([
        "point-later".into(),
        "point-first".into(),
        "point-same-clock".into(),
        "point-foreign".into(),
    ]);
    let base = QueryFilter {
        context_id: Some("point-context".into()),
        event_ids: ids,
        top_k: Some(50),
        ..Default::default()
    };
    for (filter, expected) in [
        (
            base.clone(),
            vec!["point-first", "point-same-clock", "point-later"],
        ),
        (
            QueryFilter {
                top_k: Some(2),
                ..base.clone()
            },
            vec!["point-first", "point-same-clock"],
        ),
        (
            QueryFilter {
                latest_k: Some(2),
                ..base.clone()
            },
            vec!["point-first", "point-same-clock"],
        ),
        (
            QueryFilter {
                event_id: Some("point-first".into()),
                ..base.clone()
            },
            vec!["point-first"],
        ),
        (
            QueryFilter {
                event_id: Some("missing-synthetic-root-0".into()),
                ..base.clone()
            },
            vec![],
        ),
        (
            QueryFilter {
                event_id: Some("point-foreign".into()),
                ..base
            },
            vec![],
        ),
    ] {
        let operations = std::sync::Arc::new(AtomicUsize::new(0));
        let observed = operations.clone();
        let mut connection = store.pool.acquire().await.unwrap();
        connection
            .lock_handle()
            .await
            .unwrap()
            .set_progress_handler(100, move || {
                observed.fetch_add(100, Ordering::Relaxed) < 20000
            });
        drop(connection);
        let result = store.query(filter).await;
        let mut connection = store.pool.acquire().await.unwrap();
        connection
            .lock_handle()
            .await
            .unwrap()
            .remove_progress_handler();
        assert!(
            result.is_ok(),
            "exact points must not scan retained Context history: {:?}",
            result.as_ref().err()
        );
        assert!(operations.load(Ordering::Relaxed) < 20000);
        assert_eq!(
            result
                .unwrap()
                .into_iter()
                .map(|event| event.id)
                .collect::<Vec<_>>(),
            expected
        );
    }
    store.pool.close().await;
}

#[tokio::test]
async fn root_scoped_session_history_uses_causal_index() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let rows = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT rowid, id, timestamp FROM events
           WHERE session_id = ? AND root_turn_id = ?
           ORDER BY rowid DESC LIMIT ?"#,
    )
    .bind("index-session")
    .bind("index-root")
    .bind(100_i64)
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_events_session_root"),
        "unexpected query plan: {plan}"
    );
    assert!(!plan.contains("SCAN events"), "unexpected scan: {plan}");
    let rows = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT rowid, id, timestamp FROM events
           WHERE session_id = ? AND root_turn_id = ?
             AND json_extract(payload, '$.attempt_id') = ?
           ORDER BY rowid DESC LIMIT ?"#,
    )
    .bind("index-session")
    .bind("index-root")
    .bind("index-attempt")
    .bind(100_i64)
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_events_session_root_attempt"),
        "unexpected attempt query plan: {plan}"
    );
}

#[tokio::test]
async fn session_timeline_cursor_uses_ordering_index() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let rows = sqlx::query(
        "EXPLAIN QUERY PLAN \
         SELECT t.entry_id, e.payload FROM session_message_timeline t \
         JOIN events e ON e.id = t.source_event_id \
         WHERE t.session_id = ? AND (t.visible_at_micros, t.entry_id) < (?, ?) \
         ORDER BY t.visible_at_micros DESC, t.entry_id DESC LIMIT ?",
    )
    .bind("session")
    .bind(1_i64)
    .bind("cursor")
    .bind(100_i64)
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_session_message_timeline_page"),
        "unexpected Session timeline query plan: {plan}"
    );
    assert!(!plan.contains("SCAN t"), "unexpected table scan: {plan}");
}

#[tokio::test]
async fn bounded_scheduler_history_queries_use_context_updated_indexes() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    for (table, index, terminal_statuses) in [
        (
            "threads",
            "idx_terminal_thread_page",
            "'completed', 'failed', 'cancelled'",
        ),
        (
            "thread_activations",
            "idx_thread_activations_context_updated",
            "'completed', 'cancelled', 'failed'",
        ),
    ] {
        let rows = if table == "threads" {
            use sqlx::Execute;
            let mut query = crate::memory::directory::terminal_thread_query!(
                sqlx::Sqlite,
                "ctx",
                None::<String>,
                50usize
            )
            .unwrap();
            let mut built = query.build();
            let args = built.take_arguments().unwrap().unwrap();
            sqlx::query_with(&format!("EXPLAIN QUERY PLAN {}", built.sql()), args)
                .fetch_all(&store.pool)
                .await
                .unwrap()
        } else {
            let statement = format!(
                "EXPLAIN QUERY PLAN SELECT * FROM {table} WHERE context_id = ? AND status IN ({terminal_statuses}) ORDER BY updated_at DESC, id LIMIT ?"
            );
            sqlx::query(&statement)
                .bind("ctx")
                .bind(50_i64)
                .fetch_all(&store.pool)
                .await
                .unwrap()
        };
        let plan = rows
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(plan.contains(index), "unexpected query plan: {plan}");
        assert!(
            !plan.contains("USE TEMP B-TREE"),
            "bounded history must not sort the complete Context: {plan}"
        );
    }
    let kind_cursor = crate::memory::directory::DirectoryCursor {
        sort_at: "2026-11-01T00:00:00.000Z".to_string(),
        id: "thread-000".to_string(),
    }
    .encode();
    for (with_cursor, cursor) in [(false, None::<String>), (true, Some(kind_cursor))] {
        use sqlx::Execute;
        let mut query = crate::memory::directory::terminal_thread_query!(
            sqlx::Sqlite,
            "ctx",
            cursor,
            50usize,
            false,
            Some(crate::memory::ThreadKind::Execution)
        )
        .unwrap();
        let mut built = query.build();
        let args = built.take_arguments().unwrap().unwrap();
        let plan = sqlx::query_with(&format!("EXPLAIN QUERY PLAN {}", built.sql()), args)
            .fetch_all(&store.pool)
            .await
            .unwrap()
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            plan.contains("idx_terminal_thread_kind_page"),
            "expected idx_terminal_thread_kind_page in plan: {plan}"
        );
        assert!(
            !plan.contains("SCAN source"),
            "unexpected table scan for kind history query: {plan}"
        );
        if !with_cursor {
            assert!(
                !plan.contains("USE TEMP B-TREE"),
                "head kind history query must not sort the complete Context: {plan}"
            );
        }
    }
}

#[tokio::test]
async fn event_input_previews_resolves_delegation_task_without_json_leak_or_scan() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let parent_ctx = "ctx-preview-parent";
    let child_ctx = "ctx-preview-child";
    let other_ctx = "ctx-preview-other";
    let other_child_ctx = "ctx-preview-child-other";
    for (agent_id, root_ctx) in [("agent-preview", parent_ctx), ("agent-other", other_ctx)] {
        store
            .create_agent(NewAgent {
                id: agent_id.to_string(),
                title: "Preview agent".to_string(),
                root_context_id: root_ctx.to_string(),
            })
            .await
            .unwrap();
    }
    for (ctx_id, agent_id) in [
        (parent_ctx, "agent-preview"),
        (child_ctx, "agent-preview"),
        (other_ctx, "agent-other"),
        (other_child_ctx, "agent-other"),
    ] {
        store
            .create_context(NewCognitiveContext {
                id: ctx_id.to_string(),
                agent_id: agent_id.to_string(),
                title: ctx_id.to_string(),
            })
            .await
            .unwrap();
    }
    for (sess_id, ctx_id, agent_id, mount_kind) in [
        (
            "sess-parent",
            parent_ctx,
            "agent-preview",
            SessionMountKind::ExistingContext,
        ),
        (
            "sess-child",
            child_ctx,
            "agent-preview",
            SessionMountKind::DelegationProjection,
        ),
        (
            "sess-other",
            other_ctx,
            "agent-other",
            SessionMountKind::ExistingContext,
        ),
        (
            "sess-child-other",
            other_child_ctx,
            "agent-other",
            SessionMountKind::DelegationProjection,
        ),
    ] {
        store
            .create_session(NewSession {
                id: sess_id.to_string(),
                agent_id: agent_id.to_string(),
                context_id: ctx_id.to_string(),
                parent_session_id: None,
                title: sess_id.to_string(),
                mount_kind,
            })
            .await
            .unwrap();
    }
    store
        .create_delegation(NewDelegation {
            id: "del-match".to_string(),
            agent_id: "agent-preview".to_string(),
            parent_context_id: parent_ctx.to_string(),
            parent_session_id: "sess-parent".to_string(),
            child_context_id: child_ctx.to_string(),
            child_session_id: "sess-child".to_string(),
            initiating_principal_id: None,
            task: "核对古籍引文与唐代制度史证".to_string(),
            success_when: None,
            context_scope: "isolated".to_string(),
        })
        .await
        .unwrap();
    store
        .create_delegation(NewDelegation {
            id: "del-other-ctx".to_string(),
            agent_id: "agent-other".to_string(),
            parent_context_id: other_ctx.to_string(),
            parent_session_id: "sess-other".to_string(),
            child_context_id: other_child_ctx.to_string(),
            child_session_id: "sess-child-other".to_string(),
            initiating_principal_id: None,
            task: "跨上下文不应泄漏的任务".to_string(),
            success_when: None,
            context_scope: "isolated".to_string(),
        })
        .await
        .unwrap();

    for event in [
        Event::new(
            "delegation_result_match".to_string(),
            "Sub-Agent".to_string(),
            crate::event::TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            [
                ("context_id".to_string(), serde_json::json!(parent_ctx)),
                ("session_id".to_string(), serde_json::json!("sess-parent")),
                ("delegation_id".to_string(), serde_json::json!("del-match")),
                (
                    "text".to_string(),
                    serde_json::json!(r#"{"delegation_id":"del-match","status":"completed"}"#),
                ),
            ]
            .into_iter()
            .collect(),
        ),
        Event::new(
            "delegation_failed_missing_or_other".to_string(),
            "System-Delegation".to_string(),
            crate::event::TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            [
                ("context_id".to_string(), serde_json::json!(parent_ctx)),
                ("session_id".to_string(), serde_json::json!("sess-parent")),
                (
                    "delegation_id".to_string(),
                    serde_json::json!("del-other-ctx"),
                ),
                (
                    "text".to_string(),
                    serde_json::json!(r#"{"delegation_id":"del-other-ctx","status":"failed"}"#),
                ),
            ]
            .into_iter()
            .collect(),
        ),
        Event::new(
            "plain_user_msg".to_string(),
            "Human".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            [
                ("context_id".to_string(), serde_json::json!(parent_ctx)),
                ("session_id".to_string(), serde_json::json!("sess-parent")),
                ("text".to_string(), serde_json::json!("普通消息正文")),
            ]
            .into_iter()
            .collect(),
        ),
        Event::new(
            "plain_tool_output".to_string(),
            "Tool".to_string(),
            crate::event::TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            [
                ("context_id".to_string(), serde_json::json!(parent_ctx)),
                ("session_id".to_string(), serde_json::json!("sess-parent")),
                ("text".to_string(), serde_json::json!("普通工具输出")),
            ]
            .into_iter()
            .collect(),
        ),
    ] {
        store.append(event).await.unwrap();
    }

    let previews: std::collections::HashMap<String, String> = store
        .event_input_previews(
            parent_ctx,
            &[
                "delegation_result_match".to_string(),
                "delegation_failed_missing_or_other".to_string(),
                "plain_user_msg".to_string(),
                "plain_tool_output".to_string(),
            ],
        )
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(
        previews.get("delegation_result_match").map(String::as_str),
        Some("核对古籍引文与唐代制度史证")
    );
    assert!(
        !previews.contains_key("delegation_failed_missing_or_other"),
        "missing/cross-context delegation must not fall back to raw JSON or leak cross-context task: {previews:?}"
    );
    assert_eq!(
        previews.get("plain_user_msg").map(String::as_str),
        Some("普通消息正文")
    );
    assert_eq!(
        previews.get("plain_tool_output").map(String::as_str),
        Some("普通工具输出")
    );

    let plan_rows = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT e.id, substr(
             CASE
               WHEN json_type(e.payload,'$.intent')='text' THEN json_extract(e.payload,'$.intent')
               WHEN json_type(e.payload,'$.task')='text' THEN json_extract(e.payload,'$.task')
               WHEN e.topic='chat/tool_output' AND json_type(e.payload,'$.delegation_id')='text' THEN d.task
               WHEN json_type(e.payload,'$.text')='text' THEN json_extract(e.payload,'$.text')
             END, 1, 1000
           ) AS preview
           FROM events e
           LEFT JOIN delegations d
             ON e.topic='chat/tool_output'
             AND json_type(e.payload,'$.delegation_id')='text'
             AND d.id=json_extract(e.payload,'$.delegation_id')
             AND d.parent_context_id=?
           WHERE e.id IN (?)
             AND (e.context_id=? OR (e.context_id IS NULL AND json_extract(e.payload,'$.context_id')=?))"#,
    )
    .bind(parent_ctx)
    .bind("delegation_result_match")
    .bind(parent_ctx)
    .bind(parent_ctx)
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let plan = plan_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("sqlite_autoindex_events_1"),
        "expected PK lookup on events: {plan}"
    );
    assert!(
        plan.contains("sqlite_autoindex_delegations_1"),
        "expected PK lookup on delegations: {plan}"
    );
    assert!(
        !plan.contains("SCAN"),
        "unexpected table scan in preview query: {plan}"
    );
}

#[tokio::test]
async fn event_topic_prefix_query_uses_indexed_binary_bounds() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let (lower, upper) = sqlite_topic_prefix_bounds("runtime");
    let rows = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT rowid, id, timestamp FROM events
           WHERE context_id = ? AND topic >= ? AND topic < ?
           ORDER BY timestamp DESC, rowid DESC"#,
    )
    .bind("index-context")
    .bind(lower)
    .bind(upper)
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_events_context_topic_time"),
        "unexpected query plan: {plan}"
    );

    for (id, topic) in [
        ("prefix-match", "runtime/timer"),
        ("prefix-sibling", "runtimex/timer"),
    ] {
        store
            .append(Event::new(
                id.to_string(),
                "Runtime".to_string(),
                "diagnostic".to_string(),
                topic.to_string(),
                serde_json::json!({ "context_id": "index-context" })
                    .as_object()
                    .unwrap()
                    .clone(),
            ))
            .await
            .unwrap();
    }
    let result = store
        .query(QueryFilter {
            context_id: Some("index-context".to_string()),
            topic: Some("runtime/*".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, "prefix-match");
}

#[tokio::test]
async fn recall_outbox_filters_diagnostics_bounds_text_and_fences_stale_claims() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "recall-outbox-context".to_string(),
            agent_id: "recall-agent".to_string(),
            title: "Recall outbox".to_string(),
        })
        .await
        .unwrap();
    let diagnostic = Event::new(
        "recall-diagnostic".to_string(),
        "Runtime".to_string(),
        "diagnostic".to_string(),
        "chat/context_inspect".to_string(),
        serde_json::json!({
            "context_id": "recall-outbox-context",
            "payload": "x".repeat(100_000)
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(diagnostic).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM recall_projection_outbox")
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        0,
        "diagnostic Events must never enter Recall"
    );

    let event = Event::new(
        "recall-large-user-event".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "recall-outbox-context",
            "session_id": "recall-session",
            "text": "知识".repeat(100_000)
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(event.clone()).await.unwrap();
    let stale = claim_sqlite_recall_outbox(&store.pool, "stale-worker", 1)
        .await
        .unwrap()
        .pop()
        .unwrap();
    let stale_document = materialize_sqlite_recall_claim(&store.pool, &stale)
        .await
        .unwrap();
    let mut tx = store.pool.begin().await.unwrap();
    enqueue_event_recall_in_transaction(&mut tx, &event, "recall-outbox-context", true)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut tx = store.pool.begin().await.unwrap();
    assert!(
        !finish_sqlite_recall_claim(&mut tx, &stale, stale_document.as_ref())
            .await
            .unwrap(),
        "an older claimed generation must not overwrite a newer intent"
    );
    tx.commit().await.unwrap();

    let batch = store
        .project_recall_outbox_batch("current-worker", 4)
        .await
        .unwrap();
    assert_eq!(batch.projected, 1);
    let row =
        sqlx::query("SELECT searchable_text, retired FROM recall_documents WHERE document_id = ?")
            .bind(&event.id)
            .fetch_one(&store.pool)
            .await
            .unwrap();
    assert!(row.get::<i64, _>("retired") != 0);
    assert!(
        row.get::<String, _>("searchable_text").chars().count() > 16 * 1024,
        "projection must preserve the entire large Event rather than a bounded prefix"
    );
}

#[tokio::test]
async fn recall_outbox_consumes_legacy_serialized_chunks_without_losing_suffix() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let legacy_document = serde_json::json!({
        "context_id": "legacy-outbox-context",
        "document_kind": "frame",
        "document_id": "memory/legacy-chunk-work",
        "revision": 1,
        "searchable_text": "alpha beta gamma",
        "searchable_chunks": [
            "alpha beta gamma",
            "beta gamma delta terminal suffix"
        ],
        "preview": "legacy frame",
        "retired": false,
        "updated_sequence": 1,
        "state_hash": "legacy-hash"
    });
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, claimed_by, claim_expires_at,
            last_error, created_at, updated_at)
           VALUES ('legacy-outbox-context', 'frame', 'memory/legacy-chunk-work', 1,
                   ?, 'pending', 0, ?, NULL, NULL, NULL, ?, ?)"#,
    )
    .bind(legacy_document.to_string())
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    let batch = store
        .project_recall_outbox_batch("legacy-outbox-worker", 1)
        .await
        .unwrap();
    assert_eq!(batch.projected, 1);
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT searchable_text FROM recall_documents WHERE document_id = 'memory/legacy-chunk-work'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        "alpha beta gamma delta terminal suffix"
    );
    assert!(store
        .search_recall_documents("legacy-outbox-context", "terminal suffix", 8)
        .await
        .unwrap()
        .iter()
        .any(|hit| hit.document_id == "memory/legacy-chunk-work"));
}

#[tokio::test]
async fn recall_fts_identity_survives_vacuum() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    for (document_id, searchable_text) in [
        ("vacuum-discarded", "准备 删除"),
        ("vacuum-survivor", "真空 压缩 后 仍可 召回 火炬"),
    ] {
        sqlx::query(
            r#"INSERT INTO recall_documents
               (context_id, document_kind, document_id, revision, searchable_text,
                preview, retired, updated_sequence, state_hash)
               VALUES ('vacuum-context', 'frame', ?, 1, ?, ?, 0, 1, ?)"#,
        )
        .bind(document_id)
        .bind(searchable_text)
        .bind(searchable_text)
        .bind(format!("hash-{document_id}"))
        .execute(&store.pool)
        .await
        .unwrap();
    }
    sqlx::query("DELETE FROM recall_documents WHERE document_id = 'vacuum-discarded'")
        .execute(&store.pool)
        .await
        .unwrap();
    let stable_fts_rowid = sqlx::query_scalar::<_, i64>(
        "SELECT fts_rowid FROM recall_documents WHERE document_id = 'vacuum-survivor'",
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();

    sqlx::query("VACUUM").execute(&store.pool).await.unwrap();

    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT fts_rowid FROM recall_documents WHERE document_id = 'vacuum-survivor'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        stable_fts_rowid
    );
    let hits = store
        .search_recall_documents("vacuum-context", "召回火炬", 8)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].document_id, "vacuum-survivor");
}

#[tokio::test]
async fn recall_whole_document_schema_is_idempotent() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    sqlx::query(
        r#"INSERT INTO recall_documents
           (context_id, document_kind, document_id, revision,
            searchable_text, preview, retired, updated_sequence, state_hash)
           VALUES ('legacy-context', 'frame', 'legacy-frame', 1,
                   'legacy searchable text', 'legacy', 0, 1, 'legacy-hash')"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM recall_documents_fts")
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1
    );
    let schema = sqlx::query_scalar::<_, String>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'recall_documents_fts'",
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert!(schema.contains("content='recall_documents'"), "{schema}");
    assert!(schema.contains("content_rowid='fts_rowid'"), "{schema}");
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_recall_documents_fts_rowid'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1
    );
    let trigger_sql = sqlx::query_scalar::<_, String>(
        r#"SELECT group_concat(sql, ' ') FROM sqlite_master
           WHERE type = 'trigger' AND name IN (
             'recall_documents_ai', 'recall_documents_ad', 'recall_documents_au'
           )"#,
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert!(trigger_sql.contains("old.fts_rowid"), "{trigger_sql}");
    assert!(
        !trigger_sql.contains("WHERE context_id"),
        "FTS maintenance must address one rowid, never scan metadata: {trigger_sql}"
    );
    let first_applied_at = sqlx::query_scalar::<_, String>(
        "SELECT applied_at FROM schema_migrations WHERE version = ?",
    )
    .bind(RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION)
    .fetch_one(&store.pool)
    .await
    .unwrap();
    store.pool.close().await;
    drop(store);

    let reopened = SqliteStore::new(&path).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?",)
            .bind(RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION)
            .fetch_one(&reopened.pool)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT applied_at FROM schema_migrations WHERE version = ?",
        )
        .bind(RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION)
        .fetch_one(&reopened.pool)
        .await
        .unwrap(),
        first_applied_at,
        "subsequent startup must not rerun or rewrite the backfill marker"
    );
}

#[tokio::test]
async fn structured_delta_session_tail_and_lineage_queries_use_indexes_without_temp_btree() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let tail_rows = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT rowid AS event_sequence, id, timestamp, actor, type, topic, payload
           FROM events
           WHERE session_id = ? AND topic = ?
           ORDER BY rowid DESC LIMIT ?"#,
    )
    .bind("delta-session")
    .bind("chat/assistant_call")
    .bind(32_i64)
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let tail_plan = tail_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        tail_plan.contains("idx_events_session_topic"),
        "expected idx_events_session_topic in tail query plan, got:\n{tail_plan}"
    );
    assert!(
        !tail_plan.contains("SCAN events"),
        "unexpected scan: {tail_plan}"
    );
    assert!(
        !tail_plan.contains("USE TEMP B-TREE"),
        "unexpected temp b-tree sort: {tail_plan}"
    );

    let lineage_rows = sqlx::query(
        r#"EXPLAIN QUERY PLAN
           SELECT rowid AS event_sequence, id, timestamp, actor, type, topic, payload
           FROM events
           WHERE session_id = ? AND rowid > ?
             AND type IN (?, ?) AND topic != ?
           ORDER BY rowid ASC LIMIT ?"#,
    )
    .bind("delta-session")
    .bind(10_i64)
    .bind(crate::event::TYPE_AGENT_CALL)
    .bind(crate::event::TYPE_TOOL_OUTPUT)
    .bind("chat/context_inspect")
    .bind(256_i64)
    .fetch_all(&store.pool)
    .await
    .unwrap();
    let lineage_plan = lineage_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        lineage_plan.contains("idx_events_session_sequence"),
        "expected idx_events_session_sequence in lineage query plan, got:\n{lineage_plan}"
    );
    assert!(
        !lineage_plan.contains("SCAN events"),
        "unexpected scan: {lineage_plan}"
    );
    assert!(
        !lineage_plan.contains("USE TEMP B-TREE"),
        "unexpected temp b-tree sort: {lineage_plan}"
    );
}
