//! Recovery reads only the selected Context's ordered mutation tail. A row
//! larger than the byte budget remains visible as an explicit error.
use crate::event::Event;
use sqlx::Row;
type Error = Box<dyn std::error::Error + Send + Sync>;

pub(crate) const SQLITE_STEP: &str = "SELECT id, rowid AS seq, timestamp, actor, type,
     CASE WHEN length(CAST(payload AS BLOB)) <= ?4 THEN payload END AS body
     FROM events INDEXED BY idx_events_mind_tail
     WHERE context_id=?1 AND topic='chat/context_tx_committed'
       AND rowid>?2 AND rowid<=?3 ORDER BY rowid LIMIT 1";
pub(crate) const PG_STEP: &str = "SELECT id, sequence AS seq, timestamp, actor, type,
     CASE WHEN octet_length(payload::text) <= $4 THEN payload::text END AS body
     FROM events WHERE context_id=$1 AND topic='chat/context_tx_committed'
       AND sequence>$2 AND sequence<=$3 ORDER BY sequence LIMIT 1";

macro_rules! step {
    ($name:ident, $pool:ty, $query:ident) => {
        pub(crate) async fn $name(
            pool: &$pool,
            context: &str,
            after: u64,
            through: u64,
        ) -> Result<Option<Event>, Error> {
            let row = sqlx::query($query)
                .bind(context)
                .bind(i64::try_from(after)?)
                .bind(i64::try_from(through)?)
                .bind(crate::context_db::MAX_TRANSACTION_BODY_BYTES as i64)
                .fetch_optional(pool)
                .await?;
            row.map(|row| {
                let body: Option<String> = row.try_get("body")?;
                Ok(Event {
                    id: row.try_get("id")?,
                    sequence: Some(u64::try_from(row.try_get::<i64, _>("seq")?)?),
                    timestamp: row.try_get::<String, _>("timestamp")?.parse()?,
                    actor: row.try_get("actor")?,
                    event_type: row.try_get("type")?,
                    topic: "chat/context_tx_committed".into(),
                    payload: serde_json::from_str(
                        &body.ok_or("Mind replay step exceeds byte budget")?,
                    )?,
                })
            })
            .transpose()
        }
    };
}
step!(sqlite_step, sqlx::SqlitePool, SQLITE_STEP);
step!(postgres_step, sqlx::PgPool, PG_STEP);
