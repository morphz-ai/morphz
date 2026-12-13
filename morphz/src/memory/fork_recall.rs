//! Shared lexical postings follow immutable frame *ranges*, not parent
//! Contexts. Retirements, changed relations, and replacement text detach
//! their document transactionally before it can be searched.
use super::{
    RecallDocument, RecallDocumentKind, RecallDocumentSearchRequest, RecallSearchCandidate,
    RecallSearchHit,
};
use crate::context_db::{ContextDbError, ContextDbResult};
use crate::context_db_runtime::{decode_context_state, RuntimeContextSnapshot};
use crate::orchestrator::context::all_frame_recall_documents;
use sqlx::Row;
use std::collections::HashMap;
type Error = Box<dyn std::error::Error + Send + Sync>;

pub(crate) const SCHEMA:&[&str]=&[
    "CREATE TABLE IF NOT EXISTS contextdb_fork_docs (
        digest TEXT NOT NULL REFERENCES contextdb_fork_bases(digest),ordinal BIGINT NOT NULL,
        document_id TEXT NOT NULL,revision BIGINT NOT NULL,retired BIGINT NOT NULL,state_hash TEXT NOT NULL,
        searchable_text TEXT NOT NULL, preview TEXT NOT NULL, bytes BIGINT NOT NULL,
        PRIMARY KEY(digest,ordinal), UNIQUE(digest,document_id))",
    "CREATE TABLE IF NOT EXISTS contextdb_fork_terms (
        digest TEXT NOT NULL,term TEXT NOT NULL,ordinal BIGINT NOT NULL,
        PRIMARY KEY(digest,term,ordinal))",
    "CREATE TABLE IF NOT EXISTS contextdb_fork_doc_ranges (
        context_id TEXT NOT NULL REFERENCES contextdb_forks(context_id) ON DELETE CASCADE,
        first_key BIGINT NOT NULL,last_key BIGINT NOT NULL,PRIMARY KEY(context_id,first_key))",
    "CREATE TABLE IF NOT EXISTS contextdb_fork_doc_masks (
        context_id TEXT NOT NULL REFERENCES contextdb_forks(context_id) ON DELETE CASCADE,
        document_id TEXT NOT NULL,PRIMARY KEY(context_id,document_id))",
];

fn documents(ast: &RuntimeContextSnapshot) -> ContextDbResult<Vec<RecallDocument>> {
    let state = decode_context_state(ast)?.state;
    Ok(all_frame_recall_documents(&ast.context_id, &state))
}

fn key(doc: &RecallDocument) -> (&str, &str) {
    (&doc.document_id, &doc.state_hash)
}

fn plan<'a>(
    base: &[RecallDocument],
    child: &'a [RecallDocument],
) -> (Vec<(i64, i64)>, Vec<&'a RecallDocument>) {
    let index = base
        .iter()
        .enumerate()
        .map(|(i, d)| (key(d), i as i64))
        .collect::<HashMap<_, _>>();
    let mut ranges: Vec<(i64, i64)> = Vec::new();
    let mut local = Vec::new();
    for doc in child {
        if let Some(&ordinal) = index.get(&key(doc)) {
            if let Some(last) = ranges.last_mut().filter(|r| r.1 + 1 == ordinal) {
                last.1 = ordinal;
            } else {
                ranges.push((ordinal, ordinal));
            }
        } else {
            local.push(doc);
        }
    }
    (ranges, local)
}

macro_rules! backend{
    ($name:ident,$db:ty,$upsert:path,$join:expr) => {
        pub(crate) mod $name{
            use super::*;
            type Tx<'a> = sqlx::Transaction<'a, $db>;

            pub(crate) async fn install(
                tx: &mut Tx<'_>,
                digest: &str,
                base: &RuntimeContextSnapshot,
                child: &RuntimeContextSnapshot,
                created: bool,
            ) -> ContextDbResult<()> {
                let base = documents(base)?;
                let selected = documents(child)?;
                if created {
                    let mut remaining = 64 * 1024 * 1024usize;
                    for chunk in base.chunks(64).enumerate() {
                        let mut sql=sqlx::QueryBuilder::<$db>::new(
                                        "INSERT INTO contextdb_fork_docs(digest,ordinal,document_id,revision,retired,state_hash,searchable_text,preview,bytes) ");
                        let mut postings = Vec::new();

                        let (page, docs) = chunk;
                        for (i, d) in docs.iter().enumerate() {
                            let terms =
                                crate::memory::lexical::recall_term_keys(d.searchable_text.split_whitespace());
                            remaining = remaining
                                .checked_sub(d.searchable_text.len() + d.preview.len() + terms.len() * 96)
                                .ok_or_else(|| {
                                    ContextDbError::Invalid("Branch Recall index exceeds byte budget".into())
                                })?;
                            postings.extend(terms.into_iter().map(|t| (t, (page * 64 + i) as i64)));
                        }
                        sql.push_values(docs.iter().enumerate(), |mut row, (n, d)| {
                            row.push_bind(digest)
                                .push_bind((page * 64 + n) as i64)
                                .push_bind(&d.document_id)
                                .push_bind(d.revision as i64)
                                .push_bind(i64::from(d.retired))
                                .push_bind(&d.state_hash)
                                .push_bind(&d.searchable_text)
                                .push_bind(&d.preview)
                                .push_bind((d.searchable_text.len() + d.preview.len()) as i64);
                        });
                        sql.build().execute(&mut **tx).await?;
                        for batch in postings.chunks(256) {
                            let mut query = sqlx::QueryBuilder::<$db>::new(
                                "INSERT INTO contextdb_fork_terms(digest,term,ordinal) ",
                            );
                            query.push_values(batch, |mut row, (term, n)| {
                                row.push_bind(digest).push_bind(term).push_bind(*n);
                            });
                            query.build().execute(&mut **tx).await?;
                        }
                    }
                }
                let (ranges, local) = plan(&base, &selected);
                for chunk in ranges.chunks(128) {
                    let mut sql = sqlx::QueryBuilder::<$db>::new(
                        "INSERT INTO contextdb_fork_doc_ranges(context_id,first_key,last_key) ",
                    );
                    sql.push_values(chunk, |mut row, (first, last)| {
                        row.push_bind(&child.context_id)
                            .push_bind(first)
                            .push_bind(last);
                    });
                    sql.build().execute(&mut **tx).await?;
                }
                for d in local {
                    $upsert(tx, d)
                        .await
                        .map_err(|e| ContextDbError::Invalid(e.to_string()))?;
                }
                Ok(())
            }

            pub(crate) async fn detach(
                tx: &mut Tx<'_>,
                ctx: &str,
                docs: &[RecallDocument],
            ) -> Result<(), Error> {
                for doc in docs {
                    if doc.context_id != ctx || doc.document_kind != RecallDocumentKind::Frame {
                        return Err("Invalid fork Recall route".into());
                    }
                    sqlx::query(
                        "INSERT INTO contextdb_fork_doc_masks(context_id,document_id)
                                     VALUES($1,$2) ON CONFLICT(context_id,document_id) DO NOTHING",
                    )
                    .bind(ctx)
                    .bind(&doc.document_id)
                    .execute(&mut **tx)
                    .await?;
                    $upsert(tx, doc).await?;
                }
                Ok(())
            }

            pub(crate) async fn inherited(tx: &mut Tx<'_>, doc: &RecallDocument) -> Result<bool, Error> {
                Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM contextdb_forks f
                                 JOIN contextdb_fork_docs d ON d.digest=f.digest AND d.document_id=$2 AND d.state_hash=$3
                                 JOIN contextdb_fork_doc_ranges r ON r.context_id=f.context_id AND d.ordinal BETWEEN r.first_key AND r.last_key
                                 WHERE f.context_id=$1 AND NOT EXISTS(SELECT 1 FROM contextdb_fork_doc_masks m
                                     WHERE m.context_id=f.context_id AND m.document_id=$2))")
                                 .bind(&doc.context_id).bind(&doc.document_id).bind(&doc.state_hash).fetch_one(&mut **tx).await?)
            }

            pub(crate) async fn count(pool:&sqlx::Pool<$db>,ctx:&str)->Result<u64,Error>{
                let n=sqlx::query_scalar::<_,i64>("SELECT count(*) FROM contextdb_forks f
                    JOIN contextdb_fork_doc_ranges r ON r.context_id=f.context_id
                    JOIN contextdb_fork_docs d ON d.digest=f.digest AND d.ordinal BETWEEN r.first_key AND r.last_key
                    WHERE f.context_id=$1 AND NOT EXISTS (SELECT 1 FROM contextdb_fork_doc_masks m
                    WHERE m.context_id=f.context_id AND m.document_id=d.document_id)")
                    .bind(ctx).fetch_one(pool).await?;
                Ok(u64::try_from(n)?)
            }

            pub(crate) async fn observations(
                pool: &sqlx::Pool<$db>,
                request: &RecallDocumentSearchRequest,
                terms: &[String],
                phrase: bool,
            ) -> Result<Vec<RecallSearchCandidate>, Error> {
                let ctx = &request.context_id;
                if !ctx.starts_with("fork-ctx-") {
                    return Ok(vec![]);
                }
                if terms.len() > 64 || request.excluded_event_ids.len() > 16384 {
                    return Err("Branch search exceeds query budget".into());
                }
                let mut tx = pool.begin().await?;
                crate::memory::cognitive_branch::$name::authorized(&mut tx, ctx)
                    .await?
                    .ok_or("Branch unavailable")?;
                let mut q = sqlx::QueryBuilder::<$db>::new("SELECT o.ordinal,o.event_id,e.timestamp,");
                let seq = if stringify!($name) == "sqlite" {
                    "e.rowid"
                } else {
                    "e.sequence"
                };
                q.push(seq)
                    .push(
                        " AS seq,m.bytes,CASE WHEN s.event_id IS NULL THEN 1 ELSE 0 END AS retired
                                FROM cognitive_observations o JOIN cognitive_material m ON m.digest=o.digest
                                JOIN events e ON e.context_id=o.context_id AND e.id=o.event_id
                                LEFT JOIN session_projections s ON s.event_id=e.id AND s.context_id=o.context_id
                                WHERE o.context_id=",
                    )
                    .push_bind(ctx);
                let keys = crate::memory::lexical::recall_term_keys(terms.iter().map(String::as_str));
                if !keys.is_empty() {
                    q.push(" AND EXISTS(SELECT 1 FROM cognitive_material_terms t WHERE t.digest=o.digest AND t.term IN (");
                    for (i, key) in keys.iter().enumerate() {
                        if i > 0 {
                            q.push(",");
                        }
                        q.push_bind(key);
                    }
                    q.push("))");
                }
                let local = request
                    .excluded_event_ids
                    .iter()
                    .filter_map(|id| {
                        id.strip_prefix("fork_obs_")?
                            .parse::<i64>()
                            .ok()?
                            .checked_sub(1)
                    })
                    .collect::<Vec<_>>();
                if !local.is_empty() {
                    q.push(" AND o.ordinal NOT IN (");
                    for (i, k) in local.iter().enumerate() {
                        if i > 0 {
                            q.push(",");
                        }
                        q.push_bind(*k);
                    }
                    q.push(")");
                }
                if let Some(n) = request.before_sequence {
                    q.push(" AND ")
                        .push(seq)
                        .push("<")
                        .push_bind(i64::try_from(n)?);
                }
                if let Some(n) = request.through_sequence {
                    q.push(" AND ")
                        .push(seq)
                        .push("<=")
                        .push_bind(i64::try_from(n)?);
                }
                if let Some(t) = request.start_time {
                    q.push(" AND e.timestamp>=")
                        .push_bind(t.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
                }
                if let Some(t) = request.end_time {
                    q.push(" AND e.timestamp<")
                        .push_bind(t.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
                }
                if stringify!($name) == "postgres" {
                    if let Some(x) = &request.event_visibility_snapshot {
                        q.push(" AND pg_visible_in_snapshot(e.append_xid,CAST(")
                            .push_bind(x)
                            .push(" AS pg_snapshot))");
                    }
                }
                q.push(" ORDER BY o.ordinal DESC LIMIT 513");
                let rows = q.build().fetch_all(&mut *tx).await?;
                let bytes = rows.iter().try_fold(0i64, |n, r| {
                    r.try_get::<i64, _>("bytes").map(|m| n.saturating_add(m))
                })?;
                if rows.len() > 512 || bytes > 16 * 1024 * 1024 {
                    return Err("Narrow the branch observation search".into());
                }
                if rows.is_empty() {
                    return Ok(vec![]);
                }
                let mut bodies=sqlx::QueryBuilder::<$db>::new(
                                "SELECT o.event_id,m.body FROM cognitive_observations o JOIN cognitive_material m ON m.digest=o.digest WHERE o.context_id=");
                bodies.push_bind(ctx).push(" AND o.ordinal IN (");
                for (i, row) in rows.iter().enumerate() {
                    if i > 0 {
                        bodies.push(",");
                    }
                    bodies.push_bind(row.try_get::<i64, _>("ordinal")?);
                }
                bodies.push(") LIMIT 512");
                let mut text = HashMap::new();
                for row in bodies.build().fetch_all(&mut *tx).await? {
                    text.insert(
                        row.try_get::<String, _>("event_id")?,
                        row.try_get::<String, _>("body")?,
                    );
                }
                let mut candidates = vec![];
                for row in rows {
                    let body = text
                        .remove(&row.try_get::<String, _>("event_id")?)
                        .ok_or("Missing workspace observation")?;
                    let searchable_text = crate::memory::lexical::segment_recall_text(&body);
                    if phrase && !searchable_text.contains(&terms.join(" ")) {
                        continue;
                    }
                    let id = crate::orchestrator::context::cognitive_fork::local_observation(usize::try_from(
                        row.try_get::<i64, _>("ordinal")?,
                    )?);
                    candidates.push(RecallSearchCandidate {
                        hit: RecallSearchHit {
                            document_kind: RecallDocumentKind::Event,
                            document_id: id,
                            revision: 0,
                            retired: row.try_get::<i32, _>("retired")? != 0,
                            score: 1.0,
                            preview: crate::memory::recall_match_preview(
                                &searchable_text,
                                terms,
                                &body.chars().take(500).collect::<String>(),
                            ),
                            updated_sequence: u64::try_from(row.try_get::<i64, _>("seq")?)?,
                            occurred_at: Some(row.try_get::<String, _>("timestamp")?.parse()?),
                        },
                        searchable_text,
                    });
                }
                tx.commit().await?;
                Ok(candidates)
            }

            pub(crate) async fn search(
                pool: &sqlx::Pool<$db>,
                request: &RecallDocumentSearchRequest,
                terms: &[String],
                phrase: bool,
                exact: &str,
            ) -> Result<Vec<RecallSearchCandidate>, Error> {
                if request.start_time.is_some()
                    || request.end_time.is_some()
                    || request.before_sequence.is_some()
                    || exact.is_empty()
                {
                    return Ok(Vec::new());
                }
                let Some(digest) =
                    sqlx::query_scalar::<_, String>("SELECT digest FROM contextdb_forks WHERE context_id=$1")
                        .bind(&request.context_id)
                        .fetch_optional(pool)
                        .await?
                else {
                    return Ok(Vec::new());
                };
                if terms.len() > 64 || request.excluded_frame_ids.len() > 16384 {
                    return Err("Branch search exceeds query budget".into());
                }
                let keys = crate::memory::lexical::recall_term_keys(terms.iter().map(String::as_str));
                let mut sql = sqlx::QueryBuilder::<$db>::new(
                    "WITH candidates AS (SELECT d.ordinal FROM contextdb_fork_docs d WHERE d.digest=",
                );
                sql.push_bind(&digest)
                    .push(" AND d.document_id=")
                    .push_bind(exact);
                if !keys.is_empty() {
                    sql.push(" UNION SELECT t.ordinal FROM contextdb_fork_doc_ranges r ")
                        .push($join)
                        .push(" contextdb_fork_terms t ON t.digest=")
                        .push_bind(&digest)
                        .push(" AND t.ordinal BETWEEN r.first_key AND r.last_key AND t.term IN (");
                    let mut list = sql.separated(",");
                    for key in &keys {
                        list.push_bind(key);
                    }
                    sql.push(") WHERE r.context_id=")
                        .push_bind(&request.context_id);
                }
                sql.push(
                    ") SELECT d.ordinal,d.bytes FROM candidates c INNER JOIN contextdb_fork_docs d
                                ON d.ordinal=c.ordinal AND d.digest=",
                )
                .push_bind(&digest)
                .push(" WHERE EXISTS(SELECT 1 FROM contextdb_fork_doc_ranges r WHERE r.context_id=")
                .push_bind(&request.context_id)
                .push(
                    " AND d.ordinal BETWEEN r.first_key AND r.last_key)
                                AND NOT EXISTS(SELECT 1 FROM contextdb_fork_doc_masks m WHERE m.context_id=",
                )
                .push_bind(&request.context_id)
                .push(" AND m.document_id=d.document_id)");
                if !request.excluded_frame_ids.is_empty() {
                    sql.push(" AND d.document_id NOT IN (");
                    let mut list = sql.separated(",");
                    for id in &request.excluded_frame_ids {
                        list.push_bind(id);
                    }
                    sql.push(")");
                }
                sql.push(" ORDER BY d.ordinal LIMIT 513");
                let matches = sql.build().fetch_all(pool).await?;
                let mut budget = 8 * 1024 * 1024i64;
                if matches.len() > 512 {
                    return Err("Branch Recall candidate budget exceeded; refine the query".into());
                }
                let mut ids = Vec::new();
                for m in matches {
                    budget -= m.try_get::<i64, _>("bytes")?;
                    if budget < 0 {
                        return Err("Branch Recall byte budget exceeded; refine the query".into());
                    }
                    ids.push(m.try_get::<i64, _>("ordinal")?);
                }
                if ids.is_empty() {
                    return Ok(Vec::new());
                }

                let mut q=sqlx::QueryBuilder::<$db>::new("SELECT d.document_id,d.revision,d.retired,d.preview,d.searchable_text
                                FROM contextdb_fork_docs d INNER JOIN contextdb_forks f ON d.digest=f.digest AND f.context_id=");
                q.push_bind(&request.context_id).push(" WHERE d.digest=").push_bind(&digest)
                                .push(" AND NOT EXISTS (SELECT 1 FROM contextdb_fork_doc_masks m
                                WHERE m.context_id=f.context_id AND m.document_id=d.document_id) AND d.ordinal IN (");
                let mut list = q.separated(",");
                for id in &ids {
                    list.push_bind(*id);
                }
                q.push(") ORDER BY d.ordinal LIMIT 512");
                let rows = q.build().fetch_all(pool).await?;
                if rows.len() != ids.len() {
                    return Err("Branch Recall changed during search".into());
                }
                let mut candidates = Vec::with_capacity(ids.len());
                let phrase_text = terms.join(" ");
                for row in rows {
                    let text: String = row.try_get("searchable_text")?;
                    let id: String = row.try_get("document_id")?;
                    if phrase && id != exact && !text.contains(&phrase_text) {
                        continue;
                    }
                    candidates.push(RecallSearchCandidate {
                        hit: RecallSearchHit {
                            document_kind: RecallDocumentKind::Frame,
                            document_id: id,
                            revision: u64::try_from(row.try_get::<i64, _>("revision")?)?,
                            retired: row.try_get::<i64, _>("retired")? != 0,
                            score: 1.0,
                            preview: crate::memory::recall_match_preview(
                                &text,
                                terms,
                                &row.try_get::<String, _>("preview")?,
                            ),
                            updated_sequence: 0,
                            occurred_at: None,
                        },
                        searchable_text: text,
                    });
                }
                Ok(candidates)
            }
        }
    };
}
backend!(
    sqlite,
    sqlx::Sqlite,
    crate::memory::sqlite::write_branch_document,
    "CROSS JOIN"
);
backend!(
    postgres,
    sqlx::Postgres,
    crate::memory::postgres::write_branch_document,
    "INNER JOIN"
);
