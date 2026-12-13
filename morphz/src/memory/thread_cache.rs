//! One indexed aggregate, requested only for the selected thread. No prompts,
//! individual usage bodies, or unrelated sessions cross the storage boundary.
use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadCacheUsage {
    pub attempts: i64,
    pub input_tokens: i64,
    pub reported_attempts: i64,
    pub reported_input_tokens: i64,
    pub hit_attempts: i64,
    pub hit_input_tokens: i64,
    pub cached_input_tokens: i64,
}

// Both databases use the (context_id,thread_id,type,topic) index. Missing
// cache counters must not turn into misses. An explicit zero is a measured miss.
macro_rules! aggregate {
    ($samples:literal) => {
        concat!(
            "WITH samples AS (",
            $samples,
            "),
             measured AS (
               SELECT n, CASE WHEN n > 0 AND c BETWEEN 0 AND n THEN c END AS hit
               FROM samples
             )
             SELECT count(*),
                    CAST(coalesce(sum(CASE WHEN n > 0 THEN n END),0) AS BIGINT),
                    count(hit),
                    CAST(coalesce(sum(CASE WHEN hit IS NOT NULL THEN n END),0) AS BIGINT),
                    count(CASE WHEN hit > 0 THEN 1 END),
                    CAST(coalesce(sum(CASE WHEN hit > 0 THEN n END),0) AS BIGINT),
                    CAST(coalesce(sum(hit),0) AS BIGINT)
             FROM measured"
        )
    };
}
const SQLITE: &str = aggregate!(
    "SELECT CASE WHEN json_type(payload,'$.usage.input_tokens')='integer'
                   THEN json_extract(payload,'$.usage.input_tokens') END AS n,
            CASE WHEN json_type(payload,'$.usage.cached_input_tokens')='integer'
                   THEN json_extract(payload,'$.usage.cached_input_tokens') END AS c
     FROM events WHERE context_id=? AND thread_id=? AND type='runtime_control'
                   AND topic='runtime/model_usage'"
);
const POSTGRES: &str = aggregate!(
    "SELECT CASE WHEN jsonb_typeof(payload->'usage'->'input_tokens')='number'
                      AND (payload->'usage'->>'input_tokens') ~ '^[0-9]{1,16}$'
                   THEN (payload->'usage'->>'input_tokens')::bigint END AS n,
            CASE WHEN jsonb_typeof(payload->'usage'->'cached_input_tokens')='number'
                      AND (payload->'usage'->>'cached_input_tokens') ~ '^[0-9]{1,16}$'
                   THEN (payload->'usage'->>'cached_input_tokens')::bigint END AS c
     FROM events WHERE context_id=$1 AND thread_id=$2 AND type='runtime_control'
                   AND topic='runtime/model_usage'"
);

macro_rules! reader {
    ($name:ident, $pool:ty, $sql:ident) => {
        pub(super) async fn $name(
            pool: &$pool,
            context: &str,
            thread: &str,
        ) -> Result<ThreadCacheUsage, Box<dyn std::error::Error + Send + Sync>> {
            let (
                attempts,
                input_tokens,
                reported_attempts,
                reported_input_tokens,
                hit_attempts,
                hit_input_tokens,
                cached_input_tokens,
            ) = sqlx::query_as($sql)
                .bind(context)
                .bind(thread)
                .fetch_one(pool)
                .await?;
            Ok(ThreadCacheUsage {
                attempts,
                input_tokens,
                reported_attempts,
                reported_input_tokens,
                hit_attempts,
                hit_input_tokens,
                cached_input_tokens,
            })
        }
    };
}
reader!(sqlite, sqlx::SqlitePool, SQLITE);
reader!(postgres, sqlx::PgPool, POSTGRES);

#[cfg(test)]
mod tests {
    use super::*;

    // 30 hits, one explicit miss and two unknown counters. Different contexts,
    // threads and topics must never be counted, even with a matching thread ID.
    const FIXTURE: &str = r#"INSERT INTO events VALUES
        ('ctx','t','runtime_control','runtime/model_usage','{"usage":{"input_tokens":200,"cached_input_tokens":0}}'),
        ('ctx','t','runtime_control','runtime/model_usage','{"usage":{"input_tokens":50}}'),
        ('ctx','t','runtime_control','runtime/model_usage','{"usage":{"input_tokens":10,"cached_input_tokens":11}}'),
        ('other','t','runtime_control','runtime/model_usage','{"usage":{"input_tokens":200}}'),
        ('ctx','x','runtime_control','runtime/model_usage','{"usage":{"input_tokens":200}}'),
        ('ctx','t','runtime_control','other','{"usage":{"input_tokens":200}}'),
        ('ctx','t','other','runtime/model_usage','{"usage":{"input_tokens":200}}')"#;
    const HIT: &str = r#"INSERT INTO events VALUES
        ('ctx','t','runtime_control','runtime/model_usage','{"usage":{"input_tokens":100,"cached_input_tokens":80,"output_tokens":99}}')"#;

    fn expected() -> ThreadCacheUsage {
        ThreadCacheUsage {
            attempts: 33,
            input_tokens: 3260,
            reported_attempts: 31,
            reported_input_tokens: 3200,
            hit_attempts: 30,
            hit_input_tokens: 3000,
            cached_input_tokens: 2400,
        }
    }

    macro_rules! check_counts {
        ($pool:ident, $read:ident, $payload:literal) => {{
            sqlx::query(concat!("CREATE TEMP TABLE events(context_id TEXT, thread_id TEXT, type TEXT, topic TEXT, payload ", $payload, ")"))
                .execute(&$pool).await.unwrap();
            sqlx::query("CREATE INDEX by_thread ON events(context_id,thread_id,type,topic)").execute(&$pool).await.unwrap();
            sqlx::query(FIXTURE).execute(&$pool).await.unwrap();
            for _ in 0..30 {
                sqlx::query(HIT).execute(&$pool).await.unwrap();
            }
            assert_eq!($read(&$pool, "ctx", "t").await.unwrap(), expected());
            assert_eq!($read(&$pool, "ctx", "missing").await.unwrap(), ThreadCacheUsage::default());
        }};
    }

    #[tokio::test]
    async fn sqlite_counts_only_the_selected_thread_and_uses_its_index() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        check_counts!(pool, sqlite, "TEXT");
        let plans: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {SQLITE}"))
                .bind("ctx")
                .bind("t")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert!(
            plans
                .iter()
                .any(|(_, _, _, line)| line.contains("USING INDEX by_thread")),
            "{plans:?}"
        );
    }

    #[tokio::test]
    #[ignore = "requires a dedicated MORPHZ_TEST_POSTGRES_URL"]
    async fn postgres_counts_only_the_selected_thread_and_uses_its_index() {
        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").unwrap();
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .unwrap();
        check_counts!(pool, postgres, "JSONB");
        sqlx::query("SET enable_seqscan = off")
            .execute(&pool)
            .await
            .unwrap();
        let plans: Vec<String> = sqlx::query_scalar(&format!("EXPLAIN {POSTGRES}"))
            .bind("ctx")
            .bind("t")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert!(
            plans.iter().any(|line| line.contains("by_thread")),
            "{plans:?}"
        );
    }
}
