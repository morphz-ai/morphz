//! Narrow migration scratch index: one scan of the Relations per Context,
//! then indexed, independent child pages for each Frame's document.

use crate::context_ast::decode_context_value;
use crate::context_db::MAX_TRANSACTION_BODY_BYTES;
use crate::context_store::{ContextCollection, ContextNodeValue};
use crate::orchestrator::context::append_frame_recall_relation;
use sqlx::{Postgres, Sqlite, Transaction};

type MigrationError = Box<dyn std::error::Error + Send + Sync>;
type RelationKey = (i64, String);
const PAGE_ROWS: i64 = 128;
pub(super) const DOCUMENT_BYTES: usize = 128 * 1024 * 1024;

pub(super) const CREATE_INDEX: &str = "CREATE TEMP TABLE batch2_recall_relation_endpoints (
    endpoint TEXT NOT NULL, order_key BIGINT NOT NULL, node_id TEXT NOT NULL,
    PRIMARY KEY(endpoint, order_key, node_id))";
pub(super) const CLEAR_INDEX: &str = "DELETE FROM batch2_recall_relation_endpoints";
pub(super) const DROP_INDEX: &str = "DROP TABLE batch2_recall_relation_endpoints";
const INSERT: &str = "INSERT INTO batch2_recall_relation_endpoints(endpoint, order_key, node_id)
                        VALUES ($1, $3, $4), ($2, $3, $4) ON CONFLICT DO NOTHING";
const FIRST: &str = "SELECT order_key, node_id FROM batch2_recall_relation_endpoints
                       WHERE endpoint = $1 ORDER BY order_key, node_id LIMIT $2";
const NEXT: &str = "SELECT order_key, node_id FROM batch2_recall_relation_endpoints
                      WHERE endpoint = $1 AND (order_key, node_id) > ($2, $3)
                      ORDER BY order_key, node_id LIMIT $4";

macro_rules! endpoint_reader {
    ($db:ty, $put:ident, $append:ident, $chunks:ident, $body_bytes:literal, $chunk_bytes:literal) => {
        pub(super) async fn $put(
            tx: &mut Transaction<'_, $db>, order: i64, node: &str, subject: &str, object: &str,
        ) -> Result<(), MigrationError> {
            sqlx::query(INSERT).bind(subject).bind(object).bind(order).bind(node)
                .execute(&mut **tx).await?;
            Ok(())
        }

        pub(super) async fn $append(
            tx: &mut Transaction<'_, $db>, context: &str, frame: &str, text: &mut String,
        ) -> Result<(), MigrationError> {
            if text.len() > DOCUMENT_BYTES {
                return Err(format!("Recall migration: Context '{context}' Frame '{frame}' exceeds the {DOCUMENT_BYTES}-byte single-document budget; no text was dropped").into());
            }
            let mut after: Option<RelationKey> = None;
            loop {
                let page: Vec<RelationKey> = match after.as_ref() {
                    None => sqlx::query_as(FIRST).bind(frame).bind(PAGE_ROWS)
                        .fetch_all(&mut **tx).await?,
                    Some((order, node)) => sqlx::query_as(NEXT).bind(frame).bind(order).bind(node)
                        .bind(PAGE_ROWS).fetch_all(&mut **tx).await?,
                };
                let done = page.len() < PAGE_ROWS as usize;
                for (order, node) in page {
                    let body: Option<String> = sqlx::query_scalar(concat!(
                        "SELECT CASE WHEN ", $body_bytes, " <= $3 THEN body_sexpr END ",
                        "FROM contextdb_nodes WHERE context_id = $1 AND node_id = $2"
                    )).bind(context).bind(&node).bind(MAX_TRANSACTION_BODY_BYTES as i64)
                        .fetch_one(&mut **tx).await?;
                    let body = body.ok_or_else(|| format!("Recall migration: Context '{context}' Relation '{node}' exceeds the node byte budget"))?;
                    let ContextNodeValue::Relation(relation) = decode_context_value(&body, ContextCollection::Relation)? else {
                        return Err("Recall migration expected a Relation node".into());
                    };
                    let more = relation.subject.len() + relation.relation.len() + relation.object.len() + 3;
                    if text.len().saturating_add(more) > DOCUMENT_BYTES {
                        return Err(format!("Recall migration: Context '{context}' Frame '{frame}' exceeds the {DOCUMENT_BYTES}-byte single-document budget; no text was dropped").into());
                    }
                    append_frame_recall_relation(text, &relation);
                    after = Some((order, node));
                }
                if done { return Ok(()); }
            }
        }

        pub(super) async fn $chunks(
            tx: &mut Transaction<'_, $db>, context: &str, kind: &str, id: &str,
        ) -> Result<Option<String>, MigrationError> {
            const WHERE_DOC: &str = "WHERE context_id = $1 AND document_kind = $2 AND document_id = $3";
            let first = format!("SELECT CAST(c.chunk_index AS BIGINT) FROM recall_document_chunks c {WHERE_DOC} ORDER BY c.chunk_index LIMIT $4");
            let next = format!("SELECT CAST(c.chunk_index AS BIGINT) FROM recall_document_chunks c {WHERE_DOC} AND c.chunk_index > $4 ORDER BY c.chunk_index LIMIT $5");
            let point = format!(
                "SELECT CASE WHEN {} <= $5 THEN searchable_text END FROM recall_document_chunks {WHERE_DOC} AND chunk_index = $4",
                $chunk_bytes,
            );
            let mut after: Option<i64> = None;
            let mut text = super::lexical::LegacyRecallText::default();
            loop {
                let page: Vec<i64> = match after {
                    None => sqlx::query_scalar(&first).bind(context).bind(kind).bind(id)
                        .bind(PAGE_ROWS).fetch_all(&mut **tx).await?,
                    Some(cursor) => sqlx::query_scalar(&next).bind(context).bind(kind).bind(id)
                        .bind(cursor).bind(PAGE_ROWS).fetch_all(&mut **tx).await?,
                };
                let done = page.len() < PAGE_ROWS as usize;
                for index in page {
                    let chunk: Option<String> = sqlx::query_scalar(&point)
                        .bind(context).bind(kind).bind(id).bind(index).bind(DOCUMENT_BYTES as i64)
                        .fetch_one(&mut **tx).await?;
                    let chunk = chunk.ok_or_else(|| format!("Recall migration: '{context}/{kind}/{id}' chunk {index} exceeds the document byte budget"))?;
                    text.push(&chunk);
                    if text.len() > DOCUMENT_BYTES {
                        return Err(format!("Recall migration: '{context}/{kind}/{id}' exceeds the {DOCUMENT_BYTES}-byte single-document budget; no text was dropped").into());
                    }
                    after = Some(index);
                }
                if done {
                    return Ok(after.map(|_| text.finish()));
                }
            }
        }
    };
}

endpoint_reader!(
    Sqlite,
    sqlite_put,
    sqlite_append,
    sqlite_chunks,
    "length(CAST(body_sexpr AS BLOB))",
    "length(CAST(searchable_text AS BLOB))"
);
endpoint_reader!(
    Postgres,
    postgres_put,
    postgres_append,
    postgres_chunks,
    "octet_length(body_sexpr)",
    "octet_length(searchable_text)"
);
