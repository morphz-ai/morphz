//! Copy-on-write storage for the existing Runtime AST. The local root,
//! metadata, collection commitments and changed leaves are normal Nodes.
//! A run maps an interval of immutable leaves to branch-local order keys.
//! The lookup never follows a parent Context or its current head.
use crate::context_db::{ContextDbError, ContextDbResult, ContextNodeRecord};
use crate::context_db_runtime::{RuntimeContextSnapshot, RuntimeStoragePatch, ROOT_NODE_ID};
use std::collections::HashMap;

pub(crate) const SCHEMA:&[&str]=&[
    "CREATE TABLE IF NOT EXISTS contextdb_fork_bases (
        digest TEXT PRIMARY KEY, node_count BIGINT NOT NULL, byte_count BIGINT NOT NULL,
        collecting BIGINT NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS contextdb_fork_nodes (
        digest TEXT NOT NULL REFERENCES contextdb_fork_bases(digest),
        node_id TEXT NOT NULL, parent_id TEXT NOT NULL, order_key BIGINT NOT NULL,ordinal BIGINT NOT NULL,
        owner_domain TEXT NOT NULL, node_revision BIGINT NOT NULL, body_sexpr TEXT NOT NULL,
        content_hash TEXT NOT NULL, subtree_hash TEXT NOT NULL,
        PRIMARY KEY(digest, parent_id, ordinal), UNIQUE(digest,node_id))",
    "CREATE TABLE IF NOT EXISTS contextdb_forks (
        context_id TEXT PRIMARY KEY REFERENCES contextdb_contexts(context_id) ON DELETE CASCADE,
        digest TEXT NOT NULL REFERENCES contextdb_fork_bases(digest))",
    "CREATE INDEX IF NOT EXISTS idx_contextdb_forks_digest ON contextdb_forks(digest,context_id)",
    "CREATE TABLE IF NOT EXISTS contextdb_fork_ranges (
        context_id TEXT NOT NULL REFERENCES contextdb_forks(context_id) ON DELETE CASCADE,
        parent_id TEXT NOT NULL, first_key BIGINT NOT NULL, last_key BIGINT NOT NULL, shift_by BIGINT NOT NULL,
        CHECK(first_key<=last_key), PRIMARY KEY(context_id,parent_id,first_key))",
    "CREATE TABLE IF NOT EXISTS contextdb_fork_masks (
        context_id TEXT NOT NULL REFERENCES contextdb_forks(context_id) ON DELETE CASCADE,
        node_id TEXT NOT NULL, detached_at BIGINT NOT NULL, PRIMARY KEY(context_id,node_id))",
];

pub(crate) const VIEW:&str="CREATE VIEW contextdb_resolved_nodes AS
 SELECT context_id,node_id,parent_id,order_key,owner_domain,node_revision,body_sexpr,content_hash,subtree_hash
 FROM contextdb_nodes
 UNION ALL
 SELECT f.context_id,b.node_id,b.parent_id,b.order_key+r.shift_by AS order_key,
        b.owner_domain,b.node_revision,b.body_sexpr,b.content_hash,b.subtree_hash
 FROM contextdb_forks f INNER JOIN contextdb_fork_ranges r ON r.context_id=f.context_id
 INNER JOIN contextdb_fork_nodes b ON b.digest=f.digest AND b.parent_id=r.parent_id
 AND b.ordinal BETWEEN r.first_key AND r.last_key
 WHERE NOT EXISTS(SELECT 1 FROM contextdb_fork_masks m
 WHERE m.context_id=f.context_id AND m.node_id=b.node_id)";

#[derive(Debug)]
struct Run<'a> {
    parent_id: &'a str,
    first_key: i64,
    last_key: i64,
    shift: i64,
}

struct Layout<'a> {
    local: Vec<&'a ContextNodeRecord>,
    ranges: Vec<Run<'a>>,
    base: Vec<&'a ContextNodeRecord>,
    bytes: i64,
}

fn leaf(node: &ContextNodeRecord) -> bool {
    node.parent_id
        .as_deref()
        .is_some_and(|parent| parent != ROOT_NODE_ID)
}

fn layout<'a>(
    base: &'a RuntimeContextSnapshot,
    child: &'a RuntimeContextSnapshot,
) -> ContextDbResult<Layout<'a>> {
    let mut result = Layout {
        local: Vec::new(),
        ranges: Vec::new(),
        base: Vec::new(),
        bytes: 0,
    };
    let mut by_id = HashMap::new();
    for node in base.nodes.iter().filter(|n| leaf(n)) {
        result.bytes += node.body_sexpr.len() as i64;
        // Unordered sets (including all retired and protected leaves)
        // deliberately use order_key=0. Only storage ordinals are unique.
        by_id.insert(&node.node_id, (node, result.base.len() as i64));
        result.base.push(node);
    }
    if result.bytes > 64 * 1024 * 1024 || result.base.len() > 65536 || child.nodes.len() > 65536 {
        return Err(ContextDbError::Invalid(
            "Cognitive branch exceeds AST budget".into(),
        ));
    }
    for node in &child.nodes {
        let Some(&(original, ordinal)) = by_id.get(&node.node_id).filter(|(b, _)| {
            b.parent_id == node.parent_id
                && b.owner_domain == node.owner_domain
                && b.content_hash == node.content_hash
                && b.subtree_hash == node.subtree_hash
                && b.body_sexpr == node.body_sexpr
                && b.node_revision == node.node_revision
        }) else {
            result.local.push(node);
            continue;
        };
        let shift = node.order_key - original.order_key;
        let parent_id = original.parent_id.as_deref().expect("leaf has parent");
        if let Some(last) = result.ranges.last_mut().filter(|r| {
            r.parent_id == parent_id
                && r.shift == shift
                && r.last_key.checked_add(1) == Some(ordinal)
        }) {
            last.last_key = ordinal;
        } else {
            result.ranges.push(Run {
                parent_id,
                first_key: ordinal,
                last_key: ordinal,
                shift,
            });
        }
    }
    Ok(result)
}

/// Only branch-local AST nodes are stored in a checkpoint. Shared leaf
/// ranges are immutable. A mask applies from the first detached revision.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Checkpoint {
    fork_checkpoint: u8,
    root_hash: String,
    base: String,
    local: Vec<ContextNodeRecord>,
}

fn decode_row(
    id: String,
    parent: Option<String>,
    order: i64,
    domain: String,
    revision: i64,
    body: String,
    content: String,
    subtree: String,
) -> ContextDbResult<ContextNodeRecord> {
    Ok(ContextNodeRecord {
        node_id: id,
        parent_id: parent,
        order_key: order,
        owner_domain: crate::context_db::AuthorityDomain::from_storage(&domain)?,
        node_revision: u64::try_from(revision)
            .map_err(|_| ContextDbError::Corrupt("Invalid node revision".into()))?,
        body_sexpr: body,
        content_hash: content,
        subtree_hash: subtree,
    })
}

/// A rollback replaces the logical Mind, not the immutable base. Diff against
/// the verified, branch-visible state so excluded leaves never become visible.
pub(crate) fn replacement_patch(
    current: &RuntimeContextSnapshot,
    next: RuntimeContextSnapshot,
    plan: &crate::context_store::ContextMutationPlan,
    expected_root: &str,
) -> ContextDbResult<RuntimeStoragePatch> {
    use crate::context_db_runtime::{decode_context_state, validate_runtime_snapshot};
    validate_runtime_snapshot(current)?;
    let state = decode_context_state(current)?;
    if state.revision != plan.expected_revision
        || state.state_hash != plan.expected_state_hash
        || current.context_id != plan.context_id
        || next.context_id != plan.context_id
        || next.root_hash != expected_root
        || decode_context_state(&next)?.state_hash != plan.next_state_hash
    {
        return Err(ContextDbError::Precondition(
            "Branch rollback fence changed".into(),
        ));
    }
    let mut prior = current
        .nodes
        .iter()
        .map(|n| (n.node_id.as_str(), n))
        .collect::<HashMap<_, _>>();
    let mut inserted_nodes = vec![];
    let mut updated_nodes = vec![];
    for mut node in next.nodes {
        if let Some(old) = prior.remove(node.node_id.as_str()) {
            node.node_revision = old.node_revision;
            if node != *old {
                node.node_revision = node
                    .node_revision
                    .checked_add(1)
                    .ok_or_else(|| ContextDbError::Invalid("Node revision overflow".into()))?;
                updated_nodes.push(node);
            }
        } else {
            inserted_nodes.push(node);
        }
    }
    Ok(RuntimeStoragePatch {
        expected_context_revision: current.revision,
        next_context_revision: current
            .revision
            .checked_add(1)
            .ok_or_else(|| ContextDbError::Invalid("Context revision overflow".into()))?,
        root_hash: next.root_hash,
        state_hash: plan.next_state_hash.clone(),
        deleted_node_ids: prior.into_keys().map(str::to_owned).collect(),
        inserted_nodes,
        updated_nodes,
    })
}

macro_rules! backend {
    ($name:ident,$db:ty,$view:expr) => {
        pub(crate) mod $name{
            use super::*;
            type Tx<'a> = sqlx::Transaction<'a, $db>;

            pub(crate) async fn schema(tx: &mut Tx<'_>) -> ContextDbResult<()> {
                for ddl in SCHEMA.iter().chain(crate::memory::fork_recall::SCHEMA) {
                    sqlx::query(ddl).execute(&mut **tx).await?;
                }
                sqlx::query(&$view).execute(&mut **tx).await?;
                Ok(())
            }

            pub(crate) async fn is_fork(tx: &mut Tx<'_>, ctx: &str) -> ContextDbResult<bool> {
                Ok(
                    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM contextdb_forks WHERE context_id=$1)")
                        .bind(ctx)
                        .fetch_one(&mut **tx)
                        .await?,
                )
            }

            async fn read_nodes(
                tx: &mut Tx<'_>,
                ctx: &str,
                revision: Option<i64>,
            ) -> ContextDbResult<Vec<ContextNodeRecord>> {
                use sqlx::Row;
                let rows = if let Some(version) = revision {
                    sqlx::query(
                        "SELECT b.node_id,b.parent_id,b.order_key+r.shift_by AS order_key,
                        b.owner_domain,b.node_revision,b.body_sexpr,b.content_hash,b.subtree_hash
                        FROM contextdb_forks f INNER JOIN contextdb_fork_ranges r ON r.context_id=f.context_id
                        INNER JOIN contextdb_fork_nodes b ON b.digest=f.digest AND b.parent_id=r.parent_id
                        AND b.ordinal BETWEEN r.first_key AND r.last_key
                        WHERE f.context_id=$1 AND NOT EXISTS (SELECT 1 FROM contextdb_fork_masks m
                        WHERE m.context_id=f.context_id AND m.node_id=b.node_id AND m.detached_at<=$2)
                        ORDER BY b.parent_id,b.order_key,b.node_id LIMIT 65537",
                    )
                    .bind(ctx)
                    .bind(version)
                    .fetch_all(&mut **tx)
                    .await?
                } else {
                    sqlx::query("SELECT node_id,parent_id,order_key,owner_domain,node_revision,body_sexpr,content_hash,subtree_hash
                        FROM contextdb_nodes WHERE context_id=$1 ORDER BY parent_id,order_key,node_id LIMIT 65537")
                        .bind(ctx).fetch_all(&mut **tx).await?
                };
                if rows.len() > 65536 {
                    return Err(ContextDbError::Invalid("Checkpoint node limit".into()));
                }
                rows.into_iter()
                    .map(|r| {
                        decode_row(
                            r.try_get(0)?,
                            r.try_get(1)?,
                            r.try_get(2)?,
                            r.try_get(3)?,
                            r.try_get(4)?,
                            r.try_get(5)?,
                            r.try_get(6)?,
                            r.try_get(7)?,
                        )
                    })
                    .collect()
            }
            pub(crate) async fn checkpoint(
                tx: &mut Tx<'_>,
                ctx: &str,
                state: &crate::context_state::MindState,
            ) -> ContextDbResult<serde_json::Value> {
                let Some((base, root_hash)) = sqlx::query_as::<_, (String, String)>(
                    "SELECT f.digest,c.root_hash FROM contextdb_forks f JOIN contextdb_contexts c
                     ON f.context_id=c.context_id WHERE f.context_id=$1",
                )
                .bind(ctx)
                .fetch_optional(&mut **tx)
                .await?
                else {
                    return Ok(serde_json::to_value(state)?);
                };
                let local = read_nodes(tx, ctx, None).await?;
                Ok(serde_json::to_value(Checkpoint {
                    fork_checkpoint: 1,
                    base,
                    root_hash,
                    local,
                })?)
            }

            pub(crate) async fn expand(
                pool: &sqlx::Pool<$db>,
                record: Option<crate::memory::MindSnapshotRecord>,
            ) -> ContextDbResult<Option<crate::memory::MindSnapshotRecord>> {
                let Some(mut record) = record else {
                    return Ok(None);
                };
                if record.state.get("fork_checkpoint").is_none() {
                    return Ok(Some(record));
                }
                let pinned: Checkpoint = serde_json::from_value(record.state)?;
                let ctx = &record.context_id;
                let mut tx = pool.begin().await?;
                if pinned.fork_checkpoint != 1
                    || !sqlx::query_scalar::<_, bool>(
                        "SELECT EXISTS(SELECT 1 FROM contextdb_forks WHERE context_id=$1 AND digest=$2)",
                    )
                    .bind(ctx)
                    .bind(&pinned.base)
                    .fetch_one(&mut *tx)
                    .await?
                {
                    return Err(ContextDbError::Corrupt(
                        "Missing fork checkpoint base".into(),
                    ));
                }
                let mut nodes = pinned.local;
                nodes.extend(read_nodes(&mut tx, ctx, Some(record.revision as i64)).await?);
                tx.commit().await?;
                let ast = RuntimeContextSnapshot {
                    context_id: ctx.clone(),
                    revision: record.revision + 1,
                    root_node_id: ROOT_NODE_ID.into(),
                    root_hash: pinned.root_hash,
                    nodes,
                };
                crate::context_db_runtime::validate_runtime_snapshot(&ast)?;
                let decoded = crate::context_db_runtime::decode_context_state(&ast)?;
                if decoded.revision != record.revision
                    || decoded.state_hash != record.state_hash
                    || decoded.head_event_id.as_deref() != Some(record.head_event_id.as_str())
                {
                    return Err(ContextDbError::Corrupt(
                        "Fork checkpoint commitment mismatch".into(),
                    ));
                }
                record.state = serde_json::to_value(decoded.state)?;
                Ok(Some(record))
            }

            async fn nodes(
                tx: &mut Tx<'_>,
                owner: &str,
                items: &[&ContextNodeRecord],
                base: bool,
            ) -> ContextDbResult<()> {
                for (page,chunk) in items.chunks(64).enumerate() {
                    let mut sql = sqlx::QueryBuilder::<$db>::new(if base {
                        "INSERT INTO contextdb_fork_nodes(ordinal,digest,"
                    } else {
                        "INSERT INTO contextdb_nodes(context_id,"
                    });
                    sql.push("node_id,parent_id,order_key,owner_domain,node_revision,body_sexpr,content_hash,subtree_hash) ");
                    sql.push_values(chunk.iter().enumerate(), |mut row, (index,n)| {
                        if base {row.push_bind((page * 64 + index) as i64);}
                        row.push_bind(owner)
                            .push_bind(&n.node_id)
                            .push_bind(&n.parent_id)
                            .push_bind(n.order_key)
                            .push_bind(n.owner_domain.as_str())
                            .push_bind(n.node_revision as i64)
                            .push_bind(&n.body_sexpr)
                            .push_bind(&n.content_hash)
                            .push_bind(&n.subtree_hash);
                    });
                    sql.build().execute(&mut **tx).await?;
                }
                Ok(())
            }

            /// The caller owns the transaction that installs the branch,
            /// its immutable base, initial AST commitment and dispatch intent.
            pub(crate) async fn install(
                tx: &mut Tx<'_>,
                tenant: &str,
                base: &RuntimeContextSnapshot,
                child: &RuntimeContextSnapshot,
                head: &crate::context_store::ContextStateHead,
            ) -> ContextDbResult<String> {
                let ctx = &child.context_id;
                if head.context_id != *ctx || head.revision != 0 || head.head_event_id.is_none() {
                    return Err(ContextDbError::Invalid("Invalid fork head".into()));
                }
                let layout = layout(base, child)?;
                let digest = crate::memory::cognitive_snapshot::hash(
                    b"fork-leaves-v1",
                    &(
                        tenant,
                        &base.context_id,
                        layout
                            .base
                            .iter()
                            .map(|n| (&n.node_id, n.order_key, &n.subtree_hash))
                            .collect::<Vec<_>>(),
                    ),
                )
                .map_err(|e| ContextDbError::Invalid(e.to_string()))?;
                let created = sqlx::query(
                    "INSERT INTO contextdb_fork_bases(digest,node_count,byte_count)
                                    VALUES($1,$2,$3) ON CONFLICT(digest) DO NOTHING",
                )
                .bind(&digest)
                .bind(layout.base.len() as i64)
                .bind(layout.bytes)
                .execute(&mut **tx)
                .await?
                .rows_affected();
                if created == 1 {
                    nodes(tx, &digest, &layout.base, true).await?;
                } else {
                    let lock=if stringify!($name)=="postgres"{" FOR SHARE"}else{""};
                    if sqlx::query_scalar::<_,i64>(&format!("SELECT collecting FROM contextdb_fork_bases WHERE digest=$1{lock}"))
                        .bind(&digest).fetch_optional(&mut **tx).await?!=Some(0) {
                        return Err(ContextDbError::Precondition("Branch base reclamation in progress; retry".into()));
                    }
                }
                let date = head
                    .updated_at
                    .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
                sqlx::query("INSERT INTO contextdb_contexts
                                (context_id,tenant_id,agent_id,revision,root_node_id,root_hash,schema_version,created_at,updated_at)
                                VALUES($1,$2,$2,1,$3,$4,1,$5,$5)")
                                .bind(ctx).bind(tenant).bind(&child.root_node_id).bind(&child.root_hash).bind(&date)
                                .execute(&mut **tx).await?;
                sqlx::query("INSERT INTO contextdb_runtime_heads(context_id,revision,state_hash,head_event_id,updated_at)
                                 VALUES($1,0,$2,$3,$4)")
                                .bind(ctx).bind(&head.state_hash).bind(&head.head_event_id).bind(&date)
                                .execute(&mut **tx).await?;
                sqlx::query("INSERT INTO contextdb_forks(context_id,digest) VALUES($1,$2)")
                    .bind(ctx)
                    .bind(&digest)
                    .execute(&mut **tx)
                    .await?;
                nodes(tx, ctx, &layout.local, false).await?;
                for chunk in layout.ranges.chunks(64) {
                    let mut sql = sqlx::QueryBuilder::<$db>::new(
                        "INSERT INTO contextdb_fork_ranges(context_id,parent_id,first_key,last_key,shift_by) ",
                    );
                    sql.push_values(chunk, |mut row, r| {
                        row.push_bind(ctx)
                            .push_bind(r.parent_id)
                            .push_bind(r.first_key)
                            .push_bind(r.last_key)
                            .push_bind(r.shift);
                    });
                    sql.build().execute(&mut **tx).await?;
                }
                crate::memory::fork_recall::$name::install(tx,&digest,base,child,created==1).await?;
                Ok(digest)
            }

            pub(crate) async fn apply(
                tx: &mut Tx<'_>,
                ctx: &str,
                patch: &RuntimeStoragePatch,
                updated: &str,
            ) -> ContextDbResult<()> {
                let updated_count = sqlx::query(
                    "UPDATE contextdb_contexts SET revision=$1,root_hash=$2,updated_at=$3
                                WHERE context_id=$4 AND revision=$5",
                )
                .bind(patch.next_context_revision as i64)
                .bind(&patch.root_hash)
                .bind(updated)
                .bind(ctx)
                .bind(patch.expected_context_revision as i64)
                .execute(&mut **tx)
                .await?
                .rows_affected();
                if updated_count != 1 {
                    return Err(ContextDbError::Precondition(
                        "Context fork revision changed".into(),
                    ));
                }
                let changed = patch
                    .deleted_node_ids
                    .iter()
                    .chain(patch.updated_nodes.iter().map(|n| &n.node_id))
                    .collect::<Vec<_>>();
                for chunk in changed.chunks(64) {
                    let mut masks = sqlx::QueryBuilder::<$db>::new(
                        "INSERT INTO contextdb_fork_masks(context_id,node_id,detached_at) ",
                    );
                    masks.push_values(chunk, |mut row, id| {
                        row.push_bind(ctx).push_bind(*id).push_bind(patch.expected_context_revision as i64);
                    });
                    masks.push(" ON CONFLICT(context_id,node_id) DO NOTHING");
                    masks.build().execute(&mut **tx).await?;
                    let mut delete =
                        sqlx::QueryBuilder::<$db>::new("DELETE FROM contextdb_nodes WHERE context_id=");
                    delete.push_bind(ctx).push(" AND node_id IN (");
                    let mut list = delete.separated(",");
                    for id in chunk {
                        list.push_bind(*id);
                    }
                    delete.push(")").build().execute(&mut **tx).await?;
                }
                let items = patch
                    .updated_nodes
                    .iter()
                    .chain(patch.inserted_nodes.iter())
                    .collect::<Vec<_>>();
                nodes(tx, ctx, &items, false).await
            }
        }
    };
}
backend!(
    sqlite,
    sqlx::Sqlite,
    VIEW.replace("CREATE VIEW", "CREATE VIEW IF NOT EXISTS")
);
backend!(
    postgres,
    sqlx::Postgres,
    VIEW.replace("CREATE VIEW", "CREATE OR REPLACE VIEW")
);
