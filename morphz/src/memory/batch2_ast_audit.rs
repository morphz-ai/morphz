//! Full integrity audit of a retiring ContextDB, without assembling a Mind
//! snapshot or retaining an entire collection of node hashes. Callers hold a
//! stable snapshot or the migration's exclusive writer reservation.

use crate::context_ast::{
    decode_context_head, decode_context_value, native_mind_state_hash_from_roots, ContextAstHead,
    ContextNodeHasher,
};
use crate::context_db::{AuthorityDomain, MAX_TRANSACTION_BODY_BYTES};
use crate::context_db_runtime::{
    runtime_node_id, CHECKPOINTS_NODE_ID, CLOCKS_NODE_ID, FRAMES_NODE_ID, META_NODE_ID,
    PROTECTED_NODE_ID, RELATIONS_NODE_ID, RETIRED_NODE_ID, RETIRING_NODE_ID, ROOT_BODY,
    ROOT_NODE_ID,
};
use crate::context_store::ContextCollection;
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Row, Sqlite, Transaction};

type AuditError = Box<dyn std::error::Error + Send + Sync>;
type Descriptor = (i64, String);

pub(super) type EquivalenceRow = (
    String,
    i64,
    String,
    Option<String>,
    i64,
    String,
    Option<String>,
);

pub(super) type RuntimeHead<'a> = (i64, &'a str, Option<&'a str>);

const CHILD_PAGE_ROWS: i64 = 128;
pub(super) const MAX_LEGACY_STATE_BYTES: i64 = 128 * 1024 * 1024;
const COLLECTIONS: [(i64, &str, &str, ContextCollection, bool); 6] = [
    (
        10,
        FRAMES_NODE_ID,
        "(frames)",
        ContextCollection::Frame,
        true,
    ),
    (
        20,
        RELATIONS_NODE_ID,
        "(relations)",
        ContextCollection::Relation,
        true,
    ),
    (
        30,
        RETIRED_NODE_ID,
        "(retired)",
        ContextCollection::Retired,
        false,
    ),
    (
        40,
        RETIRING_NODE_ID,
        "(retiring)",
        ContextCollection::Retiring,
        false,
    ),
    (
        50,
        PROTECTED_NODE_ID,
        "(protected)",
        ContextCollection::Protected,
        false,
    ),
    (
        60,
        CHECKPOINTS_NODE_ID,
        "(checkpoints)",
        ContextCollection::Checkpoint,
        true,
    ),
];

pub(super) fn legacy_state_sql(table: &str, length: &str, text_value: &str) -> String {
    // The old schema has one opaque value per Context. Keep that single
    // point read bounded, and explicitly refuse oversized/corrupt input
    // before retiring anything. Native AST size has no such Context cap.
    format!(
        "SELECT CASE WHEN {length} <= $2 THEN {text_value} END FROM {table} WHERE context_id = $1"
    )
}

pub(super) fn require_legacy_body(
    body: Option<String>,
    context: &str,
) -> Result<String, AuditError> {
    body.ok_or_else(|| format!(
        "legacy mind_projections Context '{context}' exceeds the {MAX_LEGACY_STATE_BYTES}-byte single-record migration budget; the legacy database was retained"
    ).into())
}

struct AuditNode {
    parent_id: Option<String>,
    order_key: i64,
    owner_domain: String,
    node_revision: i64,
    body_sexpr: Option<String>,
    content_hash: String,
    subtree_hash: String,
}

impl AuditNode {
    fn hasher(&self, node_id: &str, context_id: &str) -> Result<ContextNodeHasher, AuditError> {
        let body = self.body_sexpr.as_deref().ok_or_else(|| format!(
            "ContextDB AST '{context_id}' Node '{node_id}' exceeds the single-Node migration limit of {MAX_TRANSACTION_BODY_BYTES} bytes"
        ))?;
        if self.node_revision < 1
            || format!("{:x}", Sha256::digest(body.as_bytes())) != self.content_hash
        {
            return Err(format!("ContextDB AST '{context_id}' Node '{node_id}' has an invalid revision or content hash").into());
        }
        Ok(ContextNodeHasher::new(node_id, &self.owner_domain, body))
    }

    fn body(&self) -> &str {
        self.body_sexpr
            .as_deref()
            .expect("hasher validated that a body was read")
    }

    fn require_shape(
        &self,
        id: &str,
        parent: Option<&str>,
        order: i64,
        owner: AuthorityDomain,
        body: Option<&str>,
    ) -> Result<(), AuditError> {
        if self.parent_id.as_deref() != parent
            || self.order_key != order
            || self.owner_domain != owner.as_str()
            || body.is_some_and(|body| self.body() != body)
        {
            return Err(format!(
                "ContextDB AST Node '{id}' has an invalid schema position, authority, or body"
            )
            .into());
        }
        Ok(())
    }

    fn finish_hash(&self, id: &str, hasher: ContextNodeHasher) -> Result<String, AuditError> {
        let hash = hasher.finish();
        if self.subtree_hash != hash {
            return Err(format!("ContextDB AST Node '{id}' has an invalid subtree hash").into());
        }
        Ok(hash)
    }
}

#[async_trait::async_trait]
trait AuditRead {
    async fn header(
        &mut self,
        context: &str,
    ) -> Result<Option<(i64, String, String, i64)>, AuditError>;
    async fn node(&mut self, context: &str, id: &str) -> Result<AuditNode, AuditError>;
    async fn children(
        &mut self,
        context: &str,
        parent: &str,
        after: Option<&Descriptor>,
    ) -> Result<Vec<Descriptor>, AuditError>;
    async fn count(&mut self, context: &str) -> Result<i64, AuditError>;
}

struct Reader<'a, 'tx, Db: sqlx::Database> {
    tx: &'a mut Transaction<'tx, Db>,
    head_sql: String,
    node_sql: String,
    first_sql: String,
    next_sql: String,
    count_sql: String,
}

impl<'a, 'tx, Db: sqlx::Database> Reader<'a, 'tx, Db> {
    fn new(
        tx: &'a mut Transaction<'tx, Db>,
        contexts: String,
        nodes: String,
        body_bytes: &str,
    ) -> Self {
        let (first_sql, next_sql) = child_page_sql(&nodes);
        Self {
            tx,
            head_sql: format!("SELECT revision, root_node_id, root_hash, CAST(schema_version AS BIGINT) FROM {contexts} WHERE context_id = $1"),
            node_sql: format!("SELECT parent_id, order_key, owner_domain, node_revision, CASE WHEN {body_bytes} <= $3 THEN body_sexpr END AS body_sexpr, content_hash, subtree_hash FROM {nodes} WHERE context_id = $1 AND node_id = $2"),
            first_sql,
            next_sql,
            count_sql: format!("SELECT COUNT(*) FROM {nodes} WHERE context_id = $1"),
        }
    }
}

pub(super) fn child_page_sql(nodes: &str) -> (String, String) {
    (
        format!("SELECT order_key, node_id FROM {nodes} WHERE context_id = $1 AND parent_id = $2 ORDER BY order_key, node_id LIMIT $3"),
        format!("SELECT order_key, node_id FROM {nodes} WHERE context_id = $1 AND parent_id = $2 AND (order_key, node_id) > ($3, $4) ORDER BY order_key, node_id LIMIT $5"),
    )
}

macro_rules! impl_reader {
    ($database:ty) => {
        #[async_trait::async_trait]
        impl AuditRead for Reader<'_, '_, $database> {
            async fn header(
                &mut self,
                context: &str,
            ) -> Result<Option<(i64, String, String, i64)>, AuditError> {
                Ok(sqlx::query_as(&self.head_sql)
                    .bind(context)
                    .fetch_optional(&mut **self.tx)
                    .await?)
            }
            async fn node(&mut self, context: &str, id: &str) -> Result<AuditNode, AuditError> {
                let row = sqlx::query(&self.node_sql)
                    .bind(context)
                    .bind(id)
                    .bind(MAX_TRANSACTION_BODY_BYTES as i64)
                    .fetch_optional(&mut **self.tx)
                    .await?
                    .ok_or_else(|| format!("ContextDB AST '{context}' is missing Node '{id}'"))?;
                Ok(AuditNode {
                    parent_id: row.try_get(0)?,
                    order_key: row.try_get(1)?,
                    owner_domain: row.try_get(2)?,
                    node_revision: row.try_get(3)?,
                    body_sexpr: row.try_get(4)?,
                    content_hash: row.try_get(5)?,
                    subtree_hash: row.try_get(6)?,
                })
            }
            async fn children(
                &mut self,
                context: &str,
                parent: &str,
                after: Option<&Descriptor>,
            ) -> Result<Vec<Descriptor>, AuditError> {
                let page = match after {
                    Some((order, id)) => {
                        sqlx::query_as(&self.next_sql)
                            .bind(context)
                            .bind(parent)
                            .bind(order)
                            .bind(id)
                            .bind(CHILD_PAGE_ROWS)
                            .fetch_all(&mut **self.tx)
                            .await?
                    }
                    None => {
                        sqlx::query_as(&self.first_sql)
                            .bind(context)
                            .bind(parent)
                            .bind(CHILD_PAGE_ROWS)
                            .fetch_all(&mut **self.tx)
                            .await?
                    }
                };
                Ok(page)
            }
            async fn count(&mut self, context: &str) -> Result<i64, AuditError> {
                Ok(sqlx::query_scalar(&self.count_sql)
                    .bind(context)
                    .fetch_one(&mut **self.tx)
                    .await?)
            }
        }
    };
}
impl_reader!(Sqlite);
impl_reader!(Postgres);

pub(super) async fn sqlite(
    tx: &mut Transaction<'_, Sqlite>,
    prefix: &str,
    context: &str,
) -> Result<Option<ContextAstHead>, AuditError> {
    verify(
        &mut Reader::new(
            tx,
            format!("{prefix}contexts"),
            format!("{prefix}nodes"),
            "length(CAST(body_sexpr AS BLOB))",
        ),
        context,
    )
    .await
}

pub(super) async fn postgres(
    tx: &mut Transaction<'_, Postgres>,
    schema: &str,
    prefix: &str,
    context: &str,
) -> Result<Option<ContextAstHead>, AuditError> {
    let schema = super::postgres::quote_pg_ident(schema);
    verify(
        &mut Reader::new(
            tx,
            format!("{schema}.\"{prefix}contexts\""),
            format!("{schema}.\"{prefix}nodes\""),
            "octet_length(body_sexpr)",
        ),
        context,
    )
    .await
}

async fn verify(
    reader: &mut impl AuditRead,
    context: &str,
) -> Result<Option<ContextAstHead>, AuditError> {
    let Some((physical_revision, root_id, root_hash, schema_version)) =
        reader.header(context).await?
    else {
        return Ok(None);
    };
    if physical_revision < 1 || root_id != ROOT_NODE_ID || schema_version != 1 {
        return Err(format!(
            "ContextDB AST '{context}' has an invalid physical schema, root or revision"
        )
        .into());
    }

    let root = reader.node(context, ROOT_NODE_ID).await?;
    let mut root_hasher = root.hasher(ROOT_NODE_ID, context)?;
    root.require_shape(
        ROOT_NODE_ID,
        None,
        0,
        AuthorityDomain::RuntimeControl,
        Some(ROOT_BODY),
    )?;
    drop(root.body_sexpr);
    let meta = {
        let node = reader.node(context, META_NODE_ID).await?;
        let hasher = node.hasher(META_NODE_ID, context)?;
        node.require_shape(
            META_NODE_ID,
            Some(ROOT_NODE_ID),
            0,
            AuthorityDomain::RuntimeControl,
            None,
        )?;
        root_hasher.append_child(0, META_NODE_ID, &node.finish_hash(META_NODE_ID, hasher)?);
        decode_context_head(node.body())?
    };
    let mut covered = 3_i64; // root, metadata, mutation clocks
    let mut state_roots = Vec::with_capacity(COLLECTIONS.len() + 1);
    for (rank, parent_id, body, collection, ordered) in COLLECTIONS {
        let parent = reader.node(context, parent_id).await?;
        let mut hasher = parent.hasher(parent_id, context)?;
        parent.require_shape(
            parent_id,
            Some(ROOT_NODE_ID),
            rank,
            AuthorityDomain::AgentMind,
            Some(body),
        )?;
        covered += 1;
        let mut after = None;
        let mut index = 0_i64;
        loop {
            let page = reader.children(context, parent_id, after.as_ref()).await?;
            let done = page.len() < CHILD_PAGE_ROWS as usize;
            for (order, id) in page {
                let leaf = reader.node(context, &id).await?;
                let leaf_hasher = leaf.hasher(&id, context)?;
                leaf.require_shape(
                    &id,
                    Some(parent_id),
                    if ordered { index } else { 0 },
                    AuthorityDomain::AgentMind,
                    None,
                )?;
                let value = decode_context_value(leaf.body(), collection)?;
                if id != runtime_node_id(collection, &value.logical_id())?
                    || order != leaf.order_key
                {
                    return Err(format!(
                        "ContextDB AST '{context}' Node '{id}' has an invalid identity or order"
                    )
                    .into());
                }
                hasher.append_child(order, &id, &leaf.finish_hash(&id, leaf_hasher)?);
                after = Some((order, id));
                index += 1;
            }
            if done {
                break;
            }
        }
        covered += index;
        let hash = parent.finish_hash(parent_id, hasher)?;
        root_hasher.append_child(rank, parent_id, &hash);
        state_roots.push((rank, parent_id.to_owned(), hash));
    }
    {
        let clocks = reader.node(context, CLOCKS_NODE_ID).await?;
        let hasher = clocks.hasher(CLOCKS_NODE_ID, context)?;
        clocks.require_shape(
            CLOCKS_NODE_ID,
            Some(ROOT_NODE_ID),
            70,
            AuthorityDomain::AgentMind,
            None,
        )?;
        decode_context_value(clocks.body(), ContextCollection::MutationClocks)?;
        let hash = clocks.finish_hash(CLOCKS_NODE_ID, hasher)?;
        root_hasher.append_child(70, CLOCKS_NODE_ID, &hash);
        state_roots.push((70, CLOCKS_NODE_ID.to_owned(), hash));
    }
    if root_hasher.finish() != root_hash
        || root.subtree_hash != root_hash
        || native_mind_state_hash_from_roots(meta.revision, &state_roots)? != meta.state_hash
        || reader.count(context).await? != covered
    {
        return Err(format!("ContextDB AST '{context}' diverges from its stored root/Mind commitment or contains unreachable Nodes").into());
    }
    Ok(Some(meta))
}
