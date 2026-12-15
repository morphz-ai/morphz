use super::*;
use crate::memory::{SessionMountKind, SessionStatus};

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
    enabled: bool,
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
    let legacy = build(dir, pg, false).await?;
    legacy.start().await?;
    let a = legacy.ensure_session(session(&legacy, "history-a")).await?;
    assert!(legacy.cognitive_version_counts().is_none());
    let original = a.send("earlier", "User", Some("old".into())).await?;
    assert!(!dir.join("version.db.versions.sqlite").exists());
    drop(a);
    drop(legacy);
    let live = build(dir, pg, true).await?;
    live.start().await?;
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
            "(context-tx (base-version 0) (reason history) (create anchor (fact before)))",
        )
        .await?;
    let first = a.send("new input", "User", Some("first".into())).await?;
    engine
        .apply_context_transaction(
            context,
            "history-a",
            &format!(
                "(context-tx (base-version {}) (reason history) (revise anchor (fact later)))",
                commit.after_version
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
    drop((a, b, live));

    let rt = build(dir, pg, true).await?;
    rt.start().await?;
    let a = rt.session("history-a");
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
            assert!(rt
                .session("history-b")
                .cognitive_version("typed", &typed.id)
                .await
                .is_err());
        }
    }
    assert!(a.cognitive_version("first", &first.event_id).await.is_err());
    rt.session("history-b")
        .cognitive_version("typed", &typed.id)
        .await?;
    assert!(
        a.send("new input", "User", Some("first".into()))
            .await?
            .duplicate
    );
    let fresh = a.send("resume", "User", Some("resume".into())).await?;
    wait_point(&rt, 1).await?;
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
    let live = build(dir, false, true).await?;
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
    drop((a, live));
    sqlx::query("UPDATE mz_version_control SET generation='wrong-store'")
        .execute(&db)
        .await?;
    db.close().await;
    assert!(build(dir, false, true).await.is_err());
    let off = build(dir, false, false).await?;
    assert!(off.cognitive_version_counts().is_none());
    Ok(())
}
