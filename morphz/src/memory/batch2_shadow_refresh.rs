//! Refresh a stale, non-authoritative ContextDB shadow during offline import.
//! Do not materialize the old AST: callers have independently verified it with
//! bounded reads. Reuse the Context row and keep every historical receipt.

use crate::context_ast::ContextAstHead;
use crate::context_db::MAX_TRANSACTION_BODY_BYTES;
use crate::context_db_runtime::{materialize_context_state_snapshot, RuntimeContextSnapshot};
use crate::context_state::MindState;
use crate::context_store::ContextStateCommitment;
use chrono::SecondsFormat;
use sqlx::{Postgres, Sqlite, Transaction};

pub(super) type RefreshError = Box<dyn std::error::Error + Send + Sync>;

const SEEN: &str = "batch2_shadow_refresh_nodes";

pub(super) struct Refresh<'a> {
    pub context: &'a str,
    pub state: &'a MindState,
    pub commitment: &'a ContextStateCommitment,
    pub head: &'a ContextAstHead,
}

impl Refresh<'_> {
    fn snapshot(&self) -> Result<RuntimeContextSnapshot, RefreshError> {
        let snapshot = materialize_context_state_snapshot(
            self.context,
            self.state,
            self.commitment,
            self.head.head_event_id.as_deref(),
            self.head.updated_at,
        )?;
        if snapshot
            .nodes
            .iter()
            .any(|node| node.body_sexpr.len() > MAX_TRANSACTION_BODY_BYTES)
        {
            return Err(format!(
                "Context '{}' has a replacement Node above the migration byte budget",
                self.context
            )
            .into());
        }
        Ok(snapshot)
    }
}

macro_rules! refresh {
    ($db:ty, $function:ident) => {
        pub(super) async fn $function(
            tx: &mut Transaction<'_, $db>, schema_prefix: &str, replacement: Refresh<'_>,
        ) -> Result<(), RefreshError> {
            let snapshot = replacement.snapshot()?;
            let ctx = replacement.context;
            let contexts = format!("{schema_prefix}contextdb_contexts");
            let nodes = format!("{schema_prefix}contextdb_nodes");
            let heads = format!("{schema_prefix}contextdb_runtime_heads");
            let now = replacement.head.updated_at.to_rfc3339_opts(SecondsFormat::Nanos, true);
            let upsert_node = format!(
                r#"INSERT INTO {nodes} AS old
                   (context_id,node_id,parent_id,order_key,owner_domain,node_revision,body_sexpr,content_hash,subtree_hash)
                   VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8)
                   ON CONFLICT(context_id,node_id) DO UPDATE SET
                     parent_id = excluded.parent_id, order_key = excluded.order_key,
                     owner_domain = excluded.owner_domain, node_revision = old.node_revision + 1,
                     body_sexpr = excluded.body_sexpr, content_hash = excluded.content_hash,
                     subtree_hash = excluded.subtree_hash
                   WHERE old.parent_id IS DISTINCT FROM excluded.parent_id
                      OR old.order_key IS DISTINCT FROM excluded.order_key
                      OR old.owner_domain IS DISTINCT FROM excluded.owner_domain
                      OR old.content_hash IS DISTINCT FROM excluded.content_hash
                      OR old.subtree_hash IS DISTINCT FROM excluded.subtree_hash"#
            );
            sqlx::query(&format!("CREATE TEMP TABLE {SEEN} (node_id TEXT PRIMARY KEY)"))
                .execute(&mut **tx).await?;
            let mark = format!("INSERT INTO {SEEN}(node_id) VALUES ($1)");
            for node in snapshot.nodes {
                sqlx::query(&mark).bind(&node.node_id).execute(&mut **tx).await?;
                sqlx::query(&upsert_node)
                    .bind(ctx).bind(&node.node_id).bind(&node.parent_id).bind(node.order_key)
                    .bind(node.owner_domain.as_str()).bind(&node.body_sexpr).bind(&node.content_hash)
                    .bind(&node.subtree_hash).execute(&mut **tx).await?;
            }
            sqlx::query(&format!(
                "DELETE FROM {nodes} AS n WHERE n.context_id = $1 AND NOT EXISTS (SELECT 1 FROM {SEEN} s WHERE s.node_id = n.node_id)"
            )).bind(ctx).execute(&mut **tx).await?;
            sqlx::query(&format!("DROP TABLE {SEEN}")).execute(&mut **tx).await?;
            let changed = sqlx::query(&format!(
                r#"UPDATE {contexts} SET revision = revision + 1, root_hash = $2, updated_at = $3
                   WHERE context_id = $1 AND revision < 9223372036854775807"#
            )).bind(ctx).bind(&snapshot.root_hash).bind(&now).execute(&mut **tx).await?;
            if changed.rows_affected() != 1 {
                return Err(format!("Context '{ctx}' physical revision cannot advance").into());
            }
            let changed = sqlx::query(&format!(
                "UPDATE {heads} SET revision = $2, state_hash = $3, head_event_id = $4, updated_at = $5 WHERE context_id = $1"
            )).bind(ctx)
                .bind(i64::try_from(replacement.head.revision)?)
                .bind(&replacement.head.state_hash)
                .bind(&replacement.head.head_event_id)
                .bind(&now).execute(&mut **tx).await?;
            if changed.rows_affected() != 1 {
                return Err(format!("Context '{ctx}' shadow head disappeared during refresh").into());
            }
            Ok(())
        }
    };
}

refresh!(Sqlite, sqlite);
refresh!(Postgres, postgres);
