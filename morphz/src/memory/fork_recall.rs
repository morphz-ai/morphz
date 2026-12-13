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
        first_key BIGINT NOT NULL,last_key BIGINT NOT NULL,local_end BIGINT NOT NULL,
        PRIMARY KEY(context_id,first_key),UNIQUE(context_id,local_end))",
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
                // Prefix sums count *only* shared members of this branch.
                // They let an empty page resume inside a sparse range without
                // serializing a parent's ordinal or an excluded document ID.
                let mut local_end=0i64;
                for chunk in ranges.chunks(128) {
                    let mut sql = sqlx::QueryBuilder::<$db>::new(
                        "INSERT INTO contextdb_fork_doc_ranges(context_id,first_key,last_key,local_end) ",
                    );
                    sql.push_values(chunk, |mut row, (first, last)| {
                        local_end+=last-first+1;
                        row.push_bind(&child.context_id)
                            .push_bind(first)
                            .push_bind(last)
                            .push_bind(local_end);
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

            pub(crate) async fn branch_page(
                pool: &sqlx::Pool<$db>,
                request: &RecallDocumentSearchRequest,
                seek: Option<&crate::memory::cognitive_branch::BranchSeek>,
            ) -> Result<crate::memory::cognitive_branch::BranchMatches, Error> {
                use crate::memory::cognitive_branch::{BranchMatches, BranchSeek};
                use crate::memory::cognitive_snapshot::hash;
                let ctx = &request.context_id;
                let query = request
                    .normalized_query
                    .as_deref()
                    .ok_or("Expected keyword search")?;
                let (words, phrase) = crate::memory::recall_phrase_request(query);
                let terms = crate::memory::segment_recall_terms(words);
                if terms.len() > 64
                    || query.len() > 4096
                    || request.excluded_frame_ids.len() > 16384
                    || request.excluded_event_ids.len() > 16384
                    || request.before_sequence.is_some()
                {
                    return Err("Branch search exceeds query budget".into());
                }
                let limit = request.limit.clamp(1, 100);
                let mut tx = pool.begin().await?;
                let policy = crate::memory::cognitive_branch::$name::authorized(&mut tx, ctx)
                    .await?
                    .ok_or("Branch unavailable")?;
                let (version,digest)=sqlx::query_as::<_,(i64,String)>("SELECT h.revision,f.digest FROM contextdb_forks f JOIN contextdb_runtime_heads h ON h.context_id=f.context_id WHERE f.context_id=$1")
                         .bind(ctx).fetch_one(&mut *tx).await?;
                let version = u64::try_from(version)?;
                if request.through_mind_version.is_some_and(|v| v != version) {
                    return Err("Branch view changed; restart search".into());
                }
                let binding = hash(
                    b"branch-lexical-v1",
                    &(
                        &policy,
                        version,
                        query,
                        request.start_time,
                        request.end_time,
                        &request.excluded_frame_ids,
                        &request.excluded_event_ids,
                    ),
                )?;

                let mut position = seek.cloned().unwrap_or_else(|| BranchSeek {
                    layer: if request.start_time.is_some() || request.end_time.is_some() {
                        2
                    } else {
                        0
                    },
                    after: String::new(),
                    version,
                    binding: binding.clone(),
                    through: request.through_sequence,
                    visibility: request.event_visibility_snapshot.clone(),
                });
                if position.binding != binding
                    || position.version != version
                    || position.layer > 3
                    || position.after.len() > 512
                    || request
                        .through_sequence
                        .is_some_and(|n| position.through.is_none_or(|k| k > n))
                    || request.event_visibility_snapshot.is_some() && position.visibility.is_none()
                {
                    return Err("Branch cursor no longer valid".into());
                }
                let keys = crate::memory::lexical::recall_term_keys(terms.iter().map(String::as_str));
                let pg = stringify!($name) == "postgres";
                let mut hits = Vec::new();
                let mut bytes = 8 * 1024 * 1024i64;
                let seq = if pg { "e.sequence" } else { "e.rowid" };
                let mut visited = 0;
                let mut rounds = 0;
                while position.layer < 4 && hits.len() < limit && visited < 128 && rounds < 8 {
                    rounds += 1;
                    let layer = position.layer;
                    let cap = usize::min(limit - hits.len(), 128 - visited);
                    let event = layer >= 2;
                    let mut q = sqlx::QueryBuilder::<$db>::new("");
                    let after = position.after.clone();
                    let mut next_window = None;
                    let mut local_range = None;
                    if layer == 0 {
                        let n = if after.is_empty() {
                            0
                        } else {
                            after.parse::<i64>()?
                        };
                        if n < 0 {
                            return Err("Invalid branch position".into());
                        }
                        let Some((first, last, end)) = sqlx::query_as::<_, (i64, i64, i64)>(
                            "SELECT first_key,last_key,local_end FROM contextdb_fork_doc_ranges
                                         WHERE context_id=$1 AND local_end>$2 ORDER BY local_end LIMIT 1",
                        )
                        .bind(ctx)
                        .bind(n)
                        .fetch_optional(&mut *tx)
                        .await?
                        else {
                            position.layer += 1;
                            position.after.clear();
                            continue;
                        };
                        let lo = last + 1 - (end - n);
                        if lo < first || lo > last {
                            return Err("Invalid branch range".into());
                        }
                        let hi = last.min(lo + 127);
                        local_range = Some((n, lo));
                        next_window = Some((n + hi - lo + 1).to_string());
                        q.push(
                            "SELECT d.ordinal,d.document_id,d.bytes FROM contextdb_fork_docs d WHERE d.digest=",
                        )
                        .push_bind(&digest)
                        .push(" AND d.ordinal BETWEEN ")
                        .push_bind(lo)
                        .push(" AND ")
                        .push_bind(hi)
                        .push(" AND NOT EXISTS(SELECT 1 FROM contextdb_fork_doc_masks m WHERE m.context_id=")
                        .push_bind(ctx)
                        .push(" AND m.document_id=d.document_id)")
                        .push(" AND (d.document_id=")
                        .push_bind(query);
                        if !keys.is_empty() {
                            q.push(" OR EXISTS(SELECT 1 FROM contextdb_fork_terms t WHERE t.digest=d.digest AND t.ordinal=d.ordinal AND t.term IN (");
                            let mut list = q.separated(",");
                            for k in &keys {
                                list.push_bind(k);
                            }
                            q.push("))");
                        }
                        q.push(")");
                    } else if layer == 2 {
                        let n = if after.is_empty() {
                            sqlx::query_scalar::<_,i64>("SELECT coalesce(max(ordinal),-1)+1 FROM cognitive_observations WHERE context_id=$1")
                                            .bind(ctx).fetch_one(&mut *tx).await?
                        } else {
                            i64::try_from(
                                after
                                    .strip_prefix("fork_obs_")
                                    .ok_or("Invalid cursor")?
                                    .parse::<usize>()?
                                    .checked_sub(1)
                                    .ok_or("Invalid cursor")?,
                            )?
                        };
                        q.push("SELECT o.event_id AS document_id,o.ordinal,m.bytes FROM cognitive_observations o JOIN cognitive_material m ON m.digest=o.digest
                           JOIN events e ON e.id=o.event_id AND e.context_id=o.context_id WHERE o.context_id=").push_bind(ctx)
                           .push(" AND o.ordinal<").push_bind(n)
                           .push(" AND o.ordinal>=").push_bind(n.saturating_sub(128));
                        if n > 128 {
                            next_window = Some(
                                crate::orchestrator::context::cognitive_fork::local_observation(
                                    usize::try_from(n - 128)?,
                                ),
                            );
                        }
                        if !keys.is_empty() {
                            q.push(" AND EXISTS(SELECT 1 FROM cognitive_material_terms t WHERE t.digest=o.digest AND t.term IN (");
                            let mut list = q.separated(",");
                            for k in &keys {
                                list.push_bind(k);
                            }
                            q.push("))");
                        }
                    } else {
                        q.push("SELECT d.document_id,")
                            .push(if pg {
                                "CAST(octet_length(d.searchable_text)+octet_length(d.preview) AS BIGINT)"
                            } else {
                                "length(CAST(d.searchable_text AS blob))+length(CAST(d.preview AS blob))"
                            })
                            .push(" AS bytes FROM recall_documents d ");
                        if event {
                            q.push("JOIN events e ON e.id=d.document_id AND e.context_id=d.context_id ");
                        }
                        q.push("WHERE d.context_id=")
                            .push_bind(ctx)
                            .push(" AND d.document_kind=")
                            .push_bind(if event { "event" } else { "frame" })
                            .push(" AND d.document_id>")
                            .push_bind(&after);
                        if event {
                            q.push(" AND e.topic<>'context/fork_observation'");
                        } else {
                            q.push(" AND d.updated_sequence<=")
                                .push_bind(i64::try_from(version)?);
                        }
                    }

                    if event {
                        if let Some(n) = position.through {
                            q.push(" AND ")
                                .push(seq)
                                .push("<=")
                                .push_bind(i64::try_from(n)?);
                        }
                        if let Some(x) = position.visibility.as_ref().filter(|_| pg) {
                            q.push(" AND pg_visible_in_snapshot(e.append_xid,CAST(")
                                .push_bind(x)
                                .push(" AS pg_snapshot))");
                        }
                        if let Some(t) = request.start_time {
                            q.push(" AND e.timestamp>=")
                                .push_bind(t.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
                        }
                        if let Some(t) = request.end_time {
                            q.push(" AND e.timestamp<")
                                .push_bind(t.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
                        }
                    }
                    let excluded = if event {
                        &request.excluded_event_ids
                    } else {
                        &request.excluded_frame_ids
                    };
                    if !excluded.is_empty() {
                        if layer == 2 {
                            q.push(if pg {
                                " AND ('fork_obs_'||CAST(o.ordinal+1 AS TEXT)) NOT IN ("
                            } else {
                                " AND ('fork_obs_'||(o.ordinal+1)) NOT IN ("
                            });
                        } else {
                            q.push(" AND d.document_id NOT IN (");
                        }
                        let mut list = q.separated(",");
                        for id in excluded {
                            list.push_bind(id);
                        }
                        q.push(")");
                    }
                    q.push(match layer {
                        0 => " ORDER BY d.ordinal",
                        2 => " ORDER BY o.ordinal DESC",
                        _ => " ORDER BY d.document_id",
                    })
                    .push(" LIMIT ")
                    .push_bind((cap + 1) as i64);
                    let rows = q.build().fetch_all(&mut *tx).await?;
                    let mut candidates = Vec::new();
                    for row in rows.iter().take(cap) {
                        let size = row.try_get::<i64, _>("bytes")?;
                        if !(0..=8 * 1024 * 1024).contains(&size) {
                            return Err("Branch record exceeds read budget".into());
                        }
                        if size > bytes {
                            break;
                        }
                        bytes -= size;
                        candidates.push(row.try_get::<String, _>("document_id")?);
                    }
                    let more = rows.len() > candidates.len();
                    if candidates.is_empty() {
                        if more {
                            break;
                        }
                        if let Some(next) = next_window {
                            position.after = next;
                        } else {
                            position.layer += 1;
                            position.after.clear();
                        }
                        continue;
                    }
                    if let Some((n, lo)) = local_range {
                        let ordinal = rows[candidates.len() - 1].try_get::<i64, _>("ordinal")?;
                        position.after = (n + ordinal - lo + 1).to_string();
                    }
                    visited += candidates.len();
                    drop(q);
                    let mut body = sqlx::QueryBuilder::<$db>::new("");
                    if layer == 0 {
                        body.push("SELECT document_id,revision,retired,searchable_text,preview FROM contextdb_fork_docs WHERE digest=").push_bind(&digest)
                                .push(" AND document_id IN (");
                    } else if layer == 2 {
                        body.push("SELECT o.event_id AS document_id,o.ordinal,e.timestamp,").push(seq).push(" AS seq,
                                CASE WHEN s.event_id IS NULL THEN 1 ELSE 0 END AS retired,m.body AS searchable_text
                                FROM cognitive_observations o JOIN cognitive_material m ON m.digest=o.digest JOIN events e ON e.id=o.event_id AND e.context_id=o.context_id
                                LEFT JOIN session_projections s ON s.event_id=e.id AND s.context_id=o.context_id WHERE o.context_id=").push_bind(ctx)
                                .push(" AND o.event_id IN (");
                    } else {
                        body.push("SELECT d.document_id,d.revision,d.retired,d.searchable_text,d.preview,d.updated_sequence");
                        if event {
                            body.push(",e.timestamp");
                        }
                        body.push(" FROM recall_documents d ");
                        if event {
                            body.push("JOIN events e ON e.id=d.document_id AND e.context_id=d.context_id ");
                        }
                        body.push("WHERE d.context_id=")
                            .push_bind(ctx)
                            .push(" AND d.document_kind=")
                            .push_bind(if event { "event" } else { "frame" })
                            .push(" AND d.document_id IN (");
                    }
                    let mut list = body.separated(",");
                    for id in &candidates {
                        list.push_bind(id);
                    }
                    body.push(") LIMIT 100");
                    let mut records = HashMap::new();
                    for row in body.build().fetch_all(&mut *tx).await? {
                        records.insert(row.try_get::<String, _>("document_id")?, row);
                    }
                    for id in candidates {
                        let row = records
                            .remove(&id)
                            .ok_or("Branch material changed while reading")?;
                        let id = if layer == 2 {
                            crate::orchestrator::context::cognitive_fork::local_observation(usize::try_from(
                                row.try_get::<i64, _>("ordinal")?,
                            )?)
                        } else {
                            id
                        };
                        if layer != 0 {
                            position.after = id.clone();
                        }
                        let mut text = row.try_get::<String, _>("searchable_text")?;
                        let preview = if layer == 2 {
                            let preview = text.chars().take(500).collect::<String>();
                            text = crate::memory::lexical::segment_recall_text(&text);
                            preview
                        } else {
                            row.try_get("preview")?
                        };

                        let present = terms
                            .iter()
                            .filter(|t| text.split_whitespace().any(|v| v == t.as_str()))
                            .count();
                        if id != query && (present == 0 || phrase && !text.contains(&terms.join(" "))) {
                            continue;
                        }
                        hits.push(RecallSearchHit {
                            score: if id == query {
                                1_000_000.0
                            } else {
                                present as f64 / terms.len().max(1) as f64
                            },
                            document_kind: if event {
                                RecallDocumentKind::Event
                            } else {
                                RecallDocumentKind::Frame
                            },
                            document_id: id,
                            occurred_at: if event {
                                Some(row.try_get::<String, _>("timestamp")?.parse()?)
                            } else {
                                None
                            },
                            revision: if event {
                                0
                            } else {
                                u64::try_from(row.try_get::<i64, _>("revision")?)?
                            },
                            preview: crate::memory::recall_match_preview(&text, &terms, &preview),
                            retired: match layer {
                                0 => row.try_get::<i64, _>("retired")? != 0,
                                2 => row.try_get::<i32, _>("retired")? != 0,
                                _ => row.try_get::<bool, _>("retired")?,
                            },
                            updated_sequence: match layer {
                                0 => 0,
                                2 => u64::try_from(row.try_get::<i64, _>("seq")?)?,
                                _ => u64::try_from(row.try_get::<i64, _>("updated_sequence")?)?,
                            },
                        });
                    }
                    if !more {
                        if let Some(next) = next_window {
                            position.after = next;
                        } else {
                            position.layer += 1;
                            position.after.clear();
                        }
                    }
                }
                if sqlx::query_scalar::<_, i64>(
                    "SELECT revision FROM contextdb_runtime_heads WHERE context_id=$1",
                )
                .bind(ctx)
                .fetch_optional(&mut *tx)
                .await?
                    != Some(version as i64)
                {
                    return Err("Branch changed during search".into());
                }
                crate::memory::cognitive_branch::$name::authorized(&mut tx, ctx)
                    .await?
                    .ok_or("Branch unavailable")?;
                tx.commit().await?;
                Ok(BranchMatches {
                    hits,
                    next: (position.layer < 4).then_some(position),
                })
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
