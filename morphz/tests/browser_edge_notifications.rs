//! Exercises commit-visible Browser Edge wakeups across independent PG pools.
use morphz::memory::{postgres::PostgresStore, EdgeExecutionStore};
use std::time::Duration;

#[tokio::test]
async fn browser_edge_queue_notification_respects_commit_and_schema() {
    let Ok(url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return;
    };
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    let schema = format!(
        "browser_edge_test_{}_{}",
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
    let separator = if url.contains('?') { '&' } else { '?' };
    let routed = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
    let reader = PostgresStore::new(&routed, 4).await.unwrap();
    let writer = sqlx::PgPool::connect(&routed).await.unwrap();
    let mut hints = reader.subscribe_browser_edge_jobs().unwrap();
    // The real migrated function and WHEN condition. An independent producer
    // commits the transition, with no in-process wakeup available to readers.
    sqlx::query("CREATE TABLE fixture_edge_queue (status TEXT, provider_node_id TEXT)")
        .execute(&writer)
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER fixture_edge_queue AFTER INSERT OR UPDATE OF status ON fixture_edge_queue \
         FOR EACH ROW WHEN (NEW.status = 'queued' AND NEW.provider_node_id LIKE 'browser-edge-%') \
         EXECUTE FUNCTION morphz_notify_browser_edge_queue()",
    )
    .execute(&writer)
    .await
    .unwrap();
    let expected = format!("browser-edge-{}", "c".repeat(64));
    sqlx::query(
        "SELECT pg_notify('morphz_browser_edge_queue', json_build_array('other', $1::text)::text)",
    )
    .bind(&expected)
    .execute(&writer)
    .await
    .unwrap();
    let mut transaction = writer.begin().await.unwrap();
    sqlx::query("INSERT INTO fixture_edge_queue (status, provider_node_id) VALUES ('queued', $1)")
        .bind(&expected)
        .execute(&mut *transaction)
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(150), hints.recv())
            .await
            .is_err()
    );
    transaction.commit().await.unwrap();
    let published = tokio::time::timeout(Duration::from_secs(3), hints.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(published, expected);
    writer.close().await;
    drop(reader);
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
}
