use super::*;
use crate::memory::{SessionMountKind, SessionStatus};

#[tokio::test]
async fn memory_override_skips_default_versions_but_rejects_explicit_requirement() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.permissions.workspace_root = dir.path().to_string_lossy().into_owned();
    config.storage.sqlite.path = dir.path().join("unused.db").to_string_lossy().into_owned();
    config.storage.sqlite.max_connections = 1;
    let build = |config| {
        MorphzRuntime::builder(config, Arc::new(ReplyClient))
            .database_path(":memory:")
            .build()
    };
    let rt = build(config.clone()).await.unwrap();
    assert!(rt.cognitive_version_counts().is_none());
    assert!(rt.inner.registry.get("context_snapshot").is_none());
    assert!(!dir.path().join("unused.db.versions.sqlite").exists());
    config.storage.cognitive_versions = Some(true);
    let err = build(config).await.err().unwrap();
    assert!(err.to_string().contains("native file-backed"));
}

fn session(rt: &MorphzRuntime, id: &str) -> NewSession {
    NewSession {
        id: id.into(),
        agent_id: rt.identity().agent_id.clone(),
        context_id: rt.identity().context_id.clone(),
        title: id.into(),
        parent_session_id: None,
        mount_kind: SessionMountKind::ExistingContext,
    }
}
async fn build(
    dir: &std::path::Path,
    pg: bool,
    enabled: Option<bool>,
) -> Result<MorphzRuntime, RuntimeError> {
    let mut config = AppConfig::default();
    config.permissions.workspace_root = dir.to_string_lossy().into_owned();
    config.background_task.artifact_dir = dir.join("artifacts").to_string_lossy().into_owned();
    config.storage.cognitive_versions = enabled;
    config.storage.sqlite.path = dir.join("version.db").to_string_lossy().into_owned();
    if pg {
        config.storage.backend = StorageBackend::Postgres;
        config.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
    }
    MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .secret_store(Arc::new(SecretStore::new(
            dir.join("test.json"),
            Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                dir.join("test.env"),
            )),
        )?))
        .build()
        .await
}
async fn wait_point(rt: &MorphzRuntime, n: u64) -> Result<(), RuntimeError> {
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while rt.cognitive_version_counts().unwrap().0 < n {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .map_err(|_| {
        format!(
            "expected {n} points, found {:?}",
            rt.cognitive_version_counts()
        )
    })?;
    Ok(())
}

pub(super) async fn exercise(pg: bool) -> Result<(), RuntimeError> {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path();
    let legacy = build(dir, pg, Some(false)).await?;
    legacy.start().await?;
    let a = legacy.ensure_session(session(&legacy, "history-a")).await?;
    assert!(legacy.cognitive_version_counts().is_none());
    assert!(legacy.inner.registry.get("context_snapshot").is_none());
    let original = a.send("earlier", "User", Some("old".into())).await?;
    // This scenario reopens the store in the same Tokio runtime. Wait
    // for the corresponding durable turn, not just the input receipt:
    // background activations retain their own clones of the old store.
    let timeout = std::time::Duration::from_secs(12);
    legacy
        .wait_for_turn_reply("history-a", &original.event_id, timeout)
        .await?;
    assert!(!dir.join("version.db.versions.sqlite").exists());
    drop(a);
    drop(legacy);
    let live = build(dir, pg, None).await?;
    live.start().await?;
    assert!(live.cognitive_version_counts().is_some());
    assert!(live.inner.registry.get("context_snapshot").is_some());
    let a = live.session("history-a");
    assert!(a
        .cognitive_version("old", &original.event_id)
        .await
        .is_err());
    let engine = &live;
    let context = &live.identity().context_id;
    let commit = engine
        .apply_context_transaction(
            context,
            "history-a",
            &format!("(context-tx (base-version 0) (reason history) (derive anchor (from {}) (fact before)))",original.event_id),
        )
        .await?;
    let first = a.send("new input", "User", Some("first".into())).await?;
    engine
        .apply_context_transaction(
            context,
            "history-a",
            &format!(
                "(context-tx (base-version {}) (reason history) (revise anchor (fact later)) (retire {}))",
                commit.after_version,original.event_id
            ),
        )
        .await?;
    wait_point(&live, 1).await?;
    let initial = a.cognitive_version("first", &first.event_id).await?;
    assert_eq!(
        initial
            .mind
            .frames
            .iter()
            .find(|x| x.id == "anchor")
            .unwrap()
            .body,
        "(fact before)"
    );
    assert!(initial.inbox.values().any(|id| id == &original.event_id));
    assert!(!initial.inbox.values().any(|id| id == &first.event_id));
    assert!(
        a.send("new input", "User", Some("first".into()))
            .await?
            .duplicate
    );
    assert!(a
        .cognitive_version_as_principal("wrong", "first", &first.event_id)
        .await
        .is_err());
    assert!(a.cognitive_version("old", &first.event_id).await.is_err());
    let b = live.ensure_session(session(&live, "history-b")).await?;
    assert!(b.cognitive_version("first", &first.event_id).await.is_err());
    let again = a.cognitive_version("first", &first.event_id).await?;
    assert_eq!(again.inbox, initial.inbox);
    assert_eq!(again.mind_hash, initial.mind_hash);
    assert!(a
        .cognitive_rewind_as_principal("wrong", "first", &first.event_id, "test")
        .await
        .is_err());
    let (left, right) = tokio::join!(
        a.cognitive_rewind("first", &first.event_id, "test"),
        a.cognitive_rewind("first", &first.event_id, "test")
    );
    let (line, other) = (left?, right?);
    assert_eq!(line.context_id, other.context_id);
    assert_eq!(line.session_id, other.session_id);
    assert_ne!(line.duplicate, other.duplicate);
    assert_ne!(&line.context_id, context);
    let policy = live.inner.permissions.session_profile(&line.session_id);
    assert_eq!(
        policy.mode,
        crate::permission::PermissionMode::RequestApproval
    );
    assert_eq!(policy.sandbox_mode, SandboxMode::WorkspaceWrite);
    let stored = live.get_session(&line.session_id).await?.unwrap();
    assert_eq!(stored.permission_mode, Some(policy.mode));
    assert_eq!(stored.sandbox_mode, Some(policy.sandbox_mode));
    live.inner
        .versions
        .as_ref()
        .unwrap()
        .check_rewind_plan(
            &line.context_id,
            &line.session_id,
            &live.identity().principal_id,
            &line.projected_hash,
        )
        .await?;
    let branch = live.session(&line.session_id);
    let before = branch.inspect_context_view().await?;
    assert!(before.sexpr.contains("earlier"));
    assert_eq!(before.state.frames[0].body, "(fact before)");
    assert!(!before.sexpr.contains("new input"));
    assert_eq!(before.observations.len(), initial.inbox.len());
    assert!(before
        .observations
        .iter()
        .all(|o| o.id != original.event_id));
    assert_eq!(
        before.state.frames[0].sources,
        vec![before.observations[0].id.clone()]
    );
    for _ in 0..16 {
        live.inner
            .store
            .project_recall_outbox_batch("rewind-test", 32)
            .await?;
        if !live
            .inner
            .context_engine
            .search_recall_documents(&line.context_id, "earlier", 4)
            .await?
            .is_empty()
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        live.inner
            .context_engine
            .search_recall_documents(&line.context_id, "earlier", 4)
            .await?
            .len(),
        1
    );
    assert!(live
        .inner
        .context_engine
        .search_recall_documents(&line.context_id, "later", 4)
        .await?
        .is_empty());
    let edited = live
        .apply_context_transaction(
            &line.context_id,
            &line.session_id,
            "(context-tx (base-version 0) (reason independent) (revise anchor (fact isolated)))",
        )
        .await?;
    assert_eq!(edited.after_version, 1);
    drop(branch);
    live.update_session(
        &line.session_id,
        SessionUpdate {
            permission_mode: Some(Some(crate::permission::PermissionMode::AutoReview)),
            ..Default::default()
        },
    )
    .await?;

    let req=crate::session_io::Request::parse(json!({"io_version":"1","client_message_id":"typed",
        "message":{"format":{"id":"morphz.chat","version":"1"},"content":{"encoding":"json","value":{"text":"test"}}}}).to_string().as_bytes(),&Default::default())?;
    let typed = b
        .send_io_as_principal(req, &live.identity().principal_id)
        .await?;
    wait_point(&live, 2).await?;
    let later = b.cognitive_version("typed", &typed.id).await?;
    assert_eq!(
        later
            .mind
            .frames
            .iter()
            .find(|x| x.id == "anchor")
            .unwrap()
            .body,
        "(fact later)"
    );
    assert_eq!(live.cognitive_version_counts().unwrap().0, 2);
    live.wait_for_turn_reply("history-a", &first.event_id, timeout)
        .await?;
    live.wait_for_turn_reply("history-b", &typed.id, timeout)
        .await?;
    drop((a, b, live));

    let rt = build(dir, pg, None).await?;
    rt.start().await?;
    let a = rt.session("history-a");
    assert!(
        a.cognitive_rewind("first", &first.event_id, "test")
            .await?
            .duplicate
    );
    let restored = rt.session(&line.session_id).inspect_context_view().await?;
    assert_eq!(
        rt.inner
            .permissions
            .session_permission_mode(&line.session_id),
        Some(crate::permission::PermissionMode::AutoReview)
    );
    assert_eq!(restored.state.frames[0].body, "(fact isolated)");
    assert!(restored.sexpr.contains("earlier"));
    assert!(!restored.sexpr.contains("new input"));
    let continued = rt
        .session(&line.session_id)
        .send(
            "continue independently",
            "User",
            Some("continuation".into()),
        )
        .await?;
    assert!(!continued.duplicate);
    wait_point(&rt, 1).await?;
    let child = rt.session(&line.session_id);
    let rewind2 = child
        .cognitive_rewind("continuation", &continued.event_id, "second")
        .await?;
    let second = rt.session(&rewind2.session_id);
    let again = second.inspect_context_view().await?;
    assert_eq!(again.state.frames[0].body, "(fact isolated)");
    assert!(again.sexpr.contains("earlier"));
    assert!(!again.sexpr.contains("continue independently"));
    assert_eq!(again.observations.len(), initial.inbox.len());
    let input = second
        .send("third input", "User", Some("third".into()))
        .await?;
    wait_point(&rt, 2).await?;
    let third = second
        .cognitive_rewind("third", &input.event_id, "third")
        .await?;
    let view = rt.session(&third.session_id).inspect_context_view().await?;
    assert_eq!(view.state.frames[0].body, "(fact isolated)");
    assert_eq!(
        view.state.frames[0].sources,
        vec![view.observations[0].id.clone()]
    );
    assert!(!view.sexpr.contains("third input"));
    assert!(second
        .cognitive_version("continuation", &continued.event_id)
        .await
        .is_err());
    let original_line = a.inspect_context_view().await?;
    assert!(!original_line.sexpr.contains("continue independently"));
    assert!(original_line.sexpr.contains("new input"));
    assert_eq!(
        a.cognitive_version("first", &first.event_id).await?.inbox,
        initial.inbox
    );
    for status in [SessionStatus::Archived, SessionStatus::Active] {
        rt.update_session(
            "history-a",
            SessionUpdate {
                status: Some(status.clone()),
                ..Default::default()
            },
        )
        .await?;
        if status == SessionStatus::Archived {
            assert!(a
                .cognitive_rewind("first", &first.event_id, "unavailable")
                .await
                .is_err());
            assert!(rt
                .session("history-b")
                .cognitive_version("typed", &typed.id)
                .await
                .is_err());
        }
    }
    assert!(a.cognitive_version("first", &first.event_id).await.is_err());
    assert!(a
        .cognitive_rewind("first", &first.event_id, "test")
        .await
        .is_err());
    rt.session("history-b")
        .cognitive_version("typed", &typed.id)
        .await?;
    assert!(
        a.send("new input", "User", Some("first".into()))
            .await?
            .duplicate
    );
    let fresh = a.send("resume", "User", Some("resume".into())).await?;
    wait_point(&rt, 3).await?;
    a.cognitive_version("resume", &fresh.event_id).await?;
    Ok(())
}
#[tokio::test]
async fn sqlite_cognitive_versions() -> Result<(), RuntimeError> {
    exercise(false).await
}
#[tokio::test]
#[ignore = "requires MORPHZ_TEST_POSTGRES_URL and a private schema"]
async fn postgres_cognitive_versions() {
    isolated_storage_builder_case(
        "runtime::tests::cognitive_versions::postgres_cognitive_versions",
        "versions",
    )
    .await;
}

#[tokio::test]
async fn sqlite_cognitive_versions_quota_and_pairing() -> Result<(), RuntimeError> {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path();
    let live = build(dir, false, Some(true)).await?;
    live.start().await?;
    let a = live.ensure_session(session(&live, "failure-case")).await?;
    let saved = a.send("initial", "User", Some("initial".into())).await?;
    wait_point(&live, 1).await?;
    let ledger = dir.join("version.db.versions.sqlite");
    let db = sqlx::SqlitePool::connect(ledger.to_str().unwrap()).await?;
    sqlx::query("UPDATE mz_version_control SET capacity=used")
        .execute(&db)
        .await?;
    let gap = a.send("preserve", "User", Some("gap".into())).await?;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while live.cognitive_version_counts().unwrap().1 == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await?;
    a.cognitive_version("initial", &saved.event_id).await?;
    sqlx::query("UPDATE mz_version_control SET capacity=268435456")
        .execute(&db)
        .await?;
    assert!(
        a.send("preserve", "User", Some("gap".into()))
            .await?
            .duplicate
    );
    let next = a.send("after", "User", Some("after".into())).await?;
    wait_point(&live, 2).await?;
    assert!(a.cognitive_version("gap", &gap.event_id).await.is_err());
    assert!(a
        .cognitive_version("after", &next.event_id)
        .await?
        .inbox
        .values()
        .any(|v| v == &gap.event_id));
    let accounted:i64=sqlx::query_scalar("SELECT used=(SELECT SUM(bytes) FROM mz_version_points) FROM mz_version_control WHERE singleton=1").fetch_one(&db).await?;
    assert_eq!(accounted, 1);
    // Deliberately fail the last write, after both the ContextDB head and
    // observation projection have been installed. No partial line may survive.
    let native = sqlx::SqlitePool::connect(dir.join("version.db").to_str().unwrap()).await?;
    sqlx::query("CREATE TRIGGER fail_rewind BEFORE INSERT ON mind_snapshots WHEN NEW.context_id LIKE 'rewind_ctx_%' BEGIN SELECT RAISE(ABORT,'injected rewind failure'); END").execute(&native).await?;
    let fault = a
        .cognitive_rewind("after", &next.event_id, "recover")
        .await
        .unwrap_err();
    assert!(
        fault.to_string().contains("injected rewind failure"),
        "{fault}"
    );
    for (table, col) in [
        ("sessions", "context_id"),
        ("cognitive_contexts", "id"),
        ("contextdb_runtime_heads", "context_id"),
        ("session_projections", "context_id"),
        ("events", "context_id"),
    ] {
        let count: i64 = sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM {table} WHERE {col} LIKE 'rewind_ctx_%'"
        ))
        .fetch_one(&native)
        .await?;
        assert_eq!(count, 0, "{table}");
    }
    sqlx::query("DROP TRIGGER fail_rewind")
        .execute(&native)
        .await?;
    assert!(
        !a.cognitive_rewind("after", &next.event_id, "recover")
            .await?
            .duplicate
    );
    assert!(a
        .cognitive_rewind("initial", &saved.event_id, "recover")
        .await
        .is_err());
    assert!(a
        .cognitive_rewind("gap", &gap.event_id, "no-fallback")
        .await
        .is_err());
    native.close().await;
    drop((a, live));
    sqlx::query("UPDATE mz_version_control SET generation='wrong-store'")
        .execute(&db)
        .await?;
    db.close().await;
    assert!(build(dir, false, None).await.is_err());
    let off = build(dir, false, Some(false)).await?;
    assert!(off.cognitive_version_counts().is_none());
    Ok(())
}
