//! Optional, bounded answer evidence for a literal match on a user turn.
//! The answer is a separate historical event. Never guess from adjacency or
//! scan an entire root when its final public reply isn't near the tail.
use sqlx::{PgPool, SqlitePool};

pub struct RecallReplyRead<'a> {
    pub context: &'a str,
    pub session: &'a str,
    pub principal: &'a str,
    pub roots: &'a [String],
    pub through: u64,
    pub visibility: Option<&'a str>,
}

pub const MAX_ROOTS: usize = 4;
type Error = Box<dyn std::error::Error + Send + Sync>;
type Row = (String, String, i64, String);

pub struct RecallReply {
    pub root: String,
    pub id: String,
    pub sequence: u64,
    pub text: String,
}

impl RecallReplyRead<'_> {
    fn validate(&self) -> Result<i64, Error> {
        if self.context.is_empty()
            || self.session.is_empty()
            || self.principal.is_empty()
            || self.roots.len() > MAX_ROOTS
            || self.roots.iter().any(|id| id.is_empty() || id.len() > 512)
        {
            return Err("Invalid Recall reply page".into());
        }
        Ok(i64::try_from(self.through).unwrap_or(i64::MAX))
    }
}

// A small tail of keys per exact (session,root) accommodates terminal receipts.
// Filter on the *selected* rows to keep even a long open root bounded. A
// missing/long reply leaves ordinary lexical hits and paging intact.
const SQLITE: &str = "SELECT r.root_turn_id,r.id,r.rowid,json_extract(r.payload,'$.text')
    FROM json_each(?1) src CROSS JOIN events r ON r.rowid IN (
      SELECT e.rowid FROM events e INDEXED BY idx_events_session_root
      WHERE e.session_id=?2 AND e.root_turn_id=src.value AND e.rowid<=?3
      ORDER BY e.rowid DESC LIMIT 8
    )
    WHERE r.context_id=?4 AND r.topic='chat/reply' AND r.type='agent_call'
      AND r.main_presentation=1 AND json_extract(r.payload,'$.principal_id')=?5
      AND json_extract(r.payload,'$.delivery_kind')='turn_reply'
      AND json_extract(r.payload,'$.thread_kind')='dialogue_turn'
      AND json_extract(r.payload,'$.model_output_visibility')='public'
      AND json_extract(r.payload,'$.disposition')='deliver'
      AND json_type(r.payload,'$.text')='text'
      AND length(json_extract(r.payload,'$.text')) BETWEEN 1 AND ?6";

const POSTGRES: &str = "SELECT r.root_turn_id,r.id,r.sequence,r.payload->>'text'
    FROM unnest($1::text[]) src(root) CROSS JOIN LATERAL (
      SELECT e.context_id,e.topic,e.type,e.main_presentation,e.root_turn_id,e.id,
             e.sequence,e.payload,e.xmin AS source_xmin FROM events e
      WHERE e.session_id=$2 AND e.root_turn_id=src.root AND e.sequence<=$3
      ORDER BY e.sequence DESC LIMIT 8
    ) r
    WHERE r.context_id=$4 AND r.topic='chat/reply' AND r.type='agent_call'
      AND r.main_presentation=1 AND r.payload->>'principal_id'=$5
      AND r.payload->>'delivery_kind'='turn_reply'
      AND r.payload->>'thread_kind'='dialogue_turn'
      AND r.payload->>'model_output_visibility'='public'
      AND r.payload->>'disposition'='deliver'
      AND jsonb_typeof(r.payload->'text')='string'
      AND length(r.payload->>'text') BETWEEN 1 AND $6
      AND ($7::text IS NULL OR pg_visible_in_snapshot((r.source_xmin::text)::xid8,CAST($7::text AS pg_snapshot)))";

fn replies(rows: Vec<Row>) -> Vec<RecallReply> {
    // Never choose between conflicting public answers.
    let mut unique = std::collections::BTreeMap::new();
    for (root, id, seq, text) in rows {
        unique
            .entry(root.clone())
            .and_modify(|reply| *reply = None)
            .or_insert_with(|| {
                Some(RecallReply {
                    root,
                    id,
                    sequence: u64::try_from(seq).ok()?,
                    text,
                })
            });
    }
    unique.into_values().flatten().collect()
}

pub(super) async fn sqlite(
    pool: &SqlitePool,
    read: &RecallReplyRead<'_>,
) -> Result<Vec<RecallReply>, Error> {
    let through = read.validate()?;
    if read.visibility.is_some() {
        return Err("SQLite cannot evaluate a PostgreSQL visibility snapshot".into());
    }
    Ok(replies(
        sqlx::query_as(SQLITE)
            .bind(serde_json::to_string(read.roots)?)
            .bind(read.session)
            .bind(through)
            .bind(read.context)
            .bind(read.principal)
            .bind(super::RECALL_PREVIEW_MAX_CHARS as i64)
            .fetch_all(pool)
            .await?,
    ))
}

pub(super) async fn postgres(
    pool: &PgPool,
    read: &RecallReplyRead<'_>,
) -> Result<Vec<RecallReply>, Error> {
    let through = read.validate()?;
    Ok(replies(
        sqlx::query_as(POSTGRES)
            .bind(read.roots)
            .bind(read.session)
            .bind(through)
            .bind(read.context)
            .bind(read.principal)
            .bind(super::RECALL_PREVIEW_MAX_CHARS as i64)
            .bind(read.visibility)
            .fetch_all(pool)
            .await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(roots: &[String]) -> RecallReplyRead<'_> {
        RecallReplyRead {
            context: "c",
            session: "s",
            principal: "p",
            roots,
            through: 20010,
            visibility: None,
        }
    }

    // Overlapping root ids and interspersed unrelated rows must not pair.
    const DATA: &str = r#"INSERT INTO events(sequence,id,context_id,session_id,root_turn_id,topic,type,main_presentation,payload) VALUES
    (20001,'ans','c','s','q','chat/reply','agent_call',1,'{"principal_id":"p","delivery_kind":"turn_reply","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"public","text":"旧结论"}'),
    (20002,'principal','c','s','q','chat/reply','agent_call',1,'{"principal_id":"x","delivery_kind":"turn_reply","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"public","text":"wrong"}'),
    (20003,'ctx','bad','s','q','chat/reply','agent_call',1,'{"principal_id":"p","delivery_kind":"turn_reply","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"public","text":"wrong"}'),
    (20004,'session','c','other','q','chat/reply','agent_call',1,'{"principal_id":"p","delivery_kind":"turn_reply","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"public","text":"wrong"}'),
    (20005,'hidden','c','s','q','chat/reply','agent_call',0,'{"principal_id":"p","delivery_kind":"turn_reply","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"public","text":"wrong"}'),
    (20006,'nonpublic','c','s','q','chat/reply','agent_call',1,'{"principal_id":"p","delivery_kind":"turn_reply","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"private","text":"wrong"}'),
    (20007,'progress','c','s','q','chat/reply','agent_call',1,'{"principal_id":"p","delivery_kind":"progress","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"public","text":"wrong"}'),
    (20011,'late','c','s','q','chat/reply','agent_call',1,'{"principal_id":"p","delivery_kind":"turn_reply","thread_kind":"dialogue_turn","disposition":"deliver","model_output_visibility":"public","text":"late"}')"#;

    macro_rules! check {
        ($pool:ident,$read:ident,$types:literal,$sql:literal) => {{
            sqlx::query(concat!("CREATE TEMP TABLE events(id TEXT, context_id TEXT,session_id TEXT, root_turn_id TEXT,topic TEXT,type TEXT,main_presentation INTEGER,", $types,")")).execute(&$pool).await.unwrap();
            sqlx::query($sql).execute(&$pool).await.unwrap();
            sqlx::query(DATA).execute(&$pool).await.unwrap();
            let roots=vec!["q".to_string(),"open".to_string()];
            let mut read=request(&roots);
            let result=$read(&$pool,&read).await.unwrap();
            assert_eq!(result.len(),1);
            let one=&result[0];
            assert_eq!((&*one.id,one.sequence,&*one.text),("ans",20001,"旧结论"));
            read.through=20011;
            assert!($read(&$pool,&read).await.unwrap().is_empty(),"ambiguous answers");
            read.through=20000;
            assert!($read(&$pool,&read).await.unwrap().is_empty());
            assert!($read(&$pool,&request(&vec!["z".to_string();MAX_ROOTS+1])).await.is_err());
        }};
    }

    #[tokio::test]
    async fn sqlite_scoped_bounded_and_indexed() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        check!(
            pool,
            sqlite,
            "sequence INTEGER PRIMARY KEY,payload TEXT",
            "CREATE INDEX idx_events_session_root ON events(session_id,root_turn_id)"
        );
        sqlx::query("WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM x WHERE i<20000) INSERT INTO events(sequence,session_id,root_turn_id) SELECT i,'s','open' FROM x").execute(&pool).await.unwrap();
        assert_eq!(
            sqlite(&pool, &request(&["q".into(), "open".into()]))
                .await
                .unwrap()
                .len(),
            1
        );
        let plans: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {SQLITE}"))
                .bind("[\"q\"]")
                .bind("s")
                .bind(20010_i64)
                .bind("c")
                .bind("p")
                .bind(500_i64)
                .fetch_all(&pool)
                .await
                .unwrap();
        let plan = format!("{plans:?}");
        assert!(
            plan.contains("idx_events_session_root")
                && plan.contains("INTEGER PRIMARY KEY")
                && !plan.contains("TEMP B-TREE")
                && !plan.contains("SCAN r "),
            "{plan}"
        );
    }

    #[tokio::test]
    #[ignore = "requires a dedicated MORPHZ_TEST_POSTGRES_URL"]
    async fn postgres_scoped_bounded_and_indexed() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&std::env::var("MORPHZ_TEST_POSTGRES_URL").unwrap())
            .await
            .unwrap();
        let before: String = sqlx::query_scalar("select pg_current_snapshot()::text")
            .fetch_one(&pool)
            .await
            .unwrap();
        check!(pool,postgres,"sequence BIGINT PRIMARY KEY,payload JSONB","CREATE INDEX idx_pg_events_session_root_sequence ON events(session_id,root_turn_id,sequence DESC)");
        sqlx::query("INSERT INTO events(sequence,session_id,root_turn_id) SELECT i,'s','open' FROM generate_series(1,20000) i").execute(&pool).await.unwrap();
        sqlx::query("ANALYZE events").execute(&pool).await.unwrap();
        let roots = vec!["q".to_string(), "open".to_string()];
        let mut read = request(&roots);
        read.visibility = Some(&before);
        assert!(postgres(&pool, &read).await.unwrap().is_empty());
        let plan: Vec<String> = sqlx::query_scalar(&format!("EXPLAIN ANALYZE {POSTGRES}"))
            .bind(&roots)
            .bind("s")
            .bind(20010_i64)
            .bind("c")
            .bind("p")
            .bind(500_i64)
            .bind(&before)
            .fetch_all(&pool)
            .await
            .unwrap();
        let plan = plan.join("\n");
        assert!(
            plan.contains("idx_pg_events_session_root_sequence")
                && !plan.contains("Seq Scan on events")
                && !plan.contains("Sort "),
            "{plan}"
        );
    }
}
