//! PostgreSQL persistence adapter for the authoritative Runtime Context AST.
//!
//! This module deliberately reuses the SQLite adapter's pure schema codec and
//! mutation compiler. PostgreSQL supplies row locking, bounded reads and bulk
//! persistence; it does not independently reinterpret Mind semantics.

use super::context_db::{AuthorityDomain, ContextDbError, ContextDbResult, ContextNodeRecord};
use super::context_db_runtime::{
    apply_runtime_operations_to_basis, backfill_runtime_heads, collect_verified_retired_frame_ids,
    compile_runtime_operations, decode_context_state, decode_frame_graph_collections,
    decode_retired_event_id, diff_nodes, expected_runtime_root_hash_from_commitment,
    materialize_context_state_snapshot, runtime_collection_spec, runtime_node_id,
    validate_runtime_snapshot, ProjectionMeta, RuntimeContextSnapshot, RuntimeMutationBasis,
    RuntimeStoragePatch, FRAMES_NODE_ID, META_NODE_ID, NEEDS_RUNTIME_HEAD_BACKFILL,
    RELATIONS_NODE_ID, RETIRED_NODE_ID, RETIRING_NODE_ID, ROOT_NODE_ID,
};
use crate::context_ast::{decode_context_head, decode_context_value};
use crate::context_store::{
    ContextCollection, ContextFrameGraphRecord, ContextMutationPlan, ContextNodeValue,
    ContextStateCommitment, ContextStateHead, ContextStateMutation, ContextStateRecord,
};
use chrono::{DateTime, SecondsFormat, Utc};
use sqlx::postgres::PgRow;
use sqlx::{Executor, PgPool, Postgres, QueryBuilder, Row};
use std::collections::{BTreeSet, HashMap};

const POSTGRES_CONTEXTDB_SCHEMA_LOCK: i64 = 0x4D4F_5250_485A_4344_i64;
const SCHEMA_VERSION: i32 = 1;
// Nine bind parameters per insert row remain well below PostgreSQL's protocol
// parameter ceiling while keeping ordinary Runtime mutations at one statement.
const MAX_BULK_NODES: usize = 4_096;

#[derive(Debug, Clone)]
pub(crate) struct PostgresContextDbRuntimeAdapter {
    pool: PgPool,
}

#[derive(Debug)]
struct LockedRuntimeBasis {
    root_hash: String,
    mutation: RuntimeMutationBasis,
}

impl PostgresContextDbRuntimeAdapter {
    pub(crate) async fn attach(pool: PgPool) -> ContextDbResult<Self> {
        let adapter = Self { pool };
        adapter.initialize().await?;
        Ok(adapter)
    }

    pub(crate) fn from_pool_uninitialized(pool: PgPool) -> Self {
        Self { pool }
    }

    async fn initialize(&self) -> ContextDbResult<()> {
        let mut transaction = self.pool.begin().await?;
        Self::initialize_in_transaction(&mut transaction).await?;
        transaction.commit().await?;
        Ok(())
    }

    pub(crate) async fn initialize_in_transaction(
        transaction: &mut sqlx::Transaction<'_, Postgres>,
    ) -> ContextDbResult<()> {
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(POSTGRES_CONTEXTDB_SCHEMA_LOCK)
            .execute(&mut **transaction)
            .await?;
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS contextdb_contexts (
                   context_id TEXT PRIMARY KEY
                     REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
                   tenant_id TEXT NOT NULL,
                   agent_id TEXT NOT NULL,
                   revision BIGINT NOT NULL CHECK(revision >= 1),
                   root_node_id TEXT NOT NULL,
                   root_hash TEXT NOT NULL,
                   schema_version INTEGER NOT NULL,
                   created_at TEXT NOT NULL,
                   updated_at TEXT NOT NULL
               )"#,
        )
        .execute(&mut **transaction)
        .await?;
        // The Context row revision fences physical AST transactions. Agent
        // Mind revision is a distinct domain clock (and may start at any value
        // after migration), so keep its small authoritative head explicitly
        // instead of relying on an accidental numeric offset.
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS contextdb_runtime_heads (
                   context_id TEXT PRIMARY KEY
                     REFERENCES contextdb_contexts(context_id)
                     ON DELETE CASCADE,
                   revision BIGINT NOT NULL CHECK(revision >= 0),
                   state_hash TEXT NOT NULL,
                   head_event_id TEXT,
                   updated_at TEXT NOT NULL
               )"#,
        )
        .execute(&mut **transaction)
        .await?;
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS contextdb_nodes (
                   context_id TEXT NOT NULL
                     REFERENCES contextdb_contexts(context_id)
                     ON DELETE CASCADE,
                   node_id TEXT NOT NULL,
                   parent_id TEXT,
                   order_key BIGINT NOT NULL,
                   owner_domain TEXT NOT NULL,
                   node_revision BIGINT NOT NULL CHECK(node_revision >= 1),
                   body_sexpr TEXT NOT NULL,
                   content_hash TEXT NOT NULL,
                   subtree_hash TEXT NOT NULL,
                   PRIMARY KEY(context_id, node_id)
               )"#,
        )
        .execute(&mut **transaction)
        .await?;
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_contextdb_nodes_parent
               ON contextdb_nodes(context_id, parent_id, order_key, node_id)"#,
        )
        .execute(&mut **transaction)
        .await?;
        let needs_backfill: bool = sqlx::query_scalar(NEEDS_RUNTIME_HEAD_BACKFILL)
            .bind(META_NODE_ID)
            .fetch_one(&mut **transaction)
            .await?;
        if needs_backfill {
            backfill_runtime_heads!(transaction, "octet_length(body_sexpr)");
        }
        if !sqlx::query_scalar::<_, bool>(
            "SELECT to_regclass(quote_ident(current_schema()) || '.contextdb_resolved_nodes') IS NOT NULL",
        )
        .fetch_one(&mut **transaction)
        .await?
        {
            crate::context_db_fork::postgres::schema(transaction).await?;
        }
        // Bounded idempotency receipts contain transaction identity and a
        // digest only. They are neither Agent Trajectory nor replay history.
        sqlx::query(
            r#"CREATE TABLE IF NOT EXISTS contextdb_receipts (
                   context_id TEXT NOT NULL
                     REFERENCES contextdb_contexts(context_id)
                     ON DELETE CASCADE,
                   idempotency_key TEXT NOT NULL,
                   request_hash TEXT NOT NULL,
                   receipt_json JSONB NOT NULL,
                   committed_at TEXT NOT NULL,
                   PRIMARY KEY(context_id, idempotency_key)
               )"#,
        )
        .execute(&mut **transaction)
        .await?;
        Ok(())
    }

    pub(crate) async fn install_context_state_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &ContextStateCommitment,
        head_event_id: Option<&str>,
        updated_at: DateTime<Utc>,
    ) -> ContextDbResult<ContextStateRecord> {
        let existing = sqlx::query_scalar::<_, i64>(
            r#"SELECT revision FROM contextdb_contexts
               WHERE context_id = $1 FOR UPDATE"#,
        )
        .bind(context_id)
        .fetch_optional(&mut **transaction)
        .await?;
        if existing.is_some() {
            return self
                .load_context_state_in_transaction(transaction, context_id)
                .await?
                .ok_or_else(|| {
                    ContextDbError::Corrupt(format!(
                        "Runtime Context '{context_id}' exists without authoritative state"
                    ))
                });
        }

        let ownership =
            sqlx::query("SELECT agent_id FROM cognitive_contexts WHERE id = $1 FOR UPDATE")
                .bind(context_id)
                .fetch_optional(&mut **transaction)
                .await?
                .ok_or_else(|| {
                    ContextDbError::NotFound(format!("Runtime Context '{context_id}'"))
                })?;
        let agent_id = ownership.get::<String, _>("agent_id");
        let snapshot = materialize_context_state_snapshot(
            context_id,
            state,
            commitment,
            head_event_id,
            updated_at,
        )?;
        let now = updated_at.to_rfc3339_opts(SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO contextdb_contexts
               (context_id, tenant_id, agent_id, revision, root_node_id,
                root_hash, schema_version, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)"#,
        )
        .bind(context_id)
        .bind(&agent_id)
        .bind(&agent_id)
        .bind(i64::try_from(snapshot.revision).map_err(|_| {
            ContextDbError::Invalid("Context revision exceeds PostgreSQL BIGINT".to_string())
        })?)
        .bind(&snapshot.root_node_id)
        .bind(&snapshot.root_hash)
        .bind(SCHEMA_VERSION)
        .bind(&now)
        .execute(&mut **transaction)
        .await?;
        insert_nodes(transaction, context_id, &snapshot.nodes).await?;
        persist_runtime_head(
            transaction,
            context_id,
            state.version,
            commitment.state_hash(),
            head_event_id,
            updated_at,
        )
        .await?;
        Ok(ContextStateRecord {
            context_id: context_id.to_string(),
            revision: state.version,
            state: state.clone(),
            state_hash: commitment.state_hash().to_string(),
            head_event_id: head_event_id.map(str::to_string),
            updated_at,
        })
    }

    pub(crate) async fn sync_context_state_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &ContextStateCommitment,
        head_event_id: Option<&str>,
        updated_at: DateTime<Utc>,
    ) -> ContextDbResult<ContextStateRecord> {
        if commitment.revision() != state.version
            || commitment
                != &crate::context_store::context_state_commitment(state)
                    .map_err(ContextDbError::Invalid)?
        {
            return Err(ContextDbError::Precondition(
                "broad Context state differs from its native commitment".to_string(),
            ));
        }
        let snapshot = self
            .load_runtime_snapshot_for_update(transaction, context_id)
            .await?
            .ok_or_else(|| ContextDbError::NotFound(format!("Context '{context_id}'/state")))?;
        let state_hash = commitment.state_hash().to_string();
        let desired = super::context_db_runtime::desired_nodes(
            state,
            ProjectionMeta {
                revision: state.version,
                state_hash: state_hash.clone(),
                head_event_id: head_event_id.map(str::to_string),
                updated_at,
            },
        )?;
        let operations = diff_nodes(&snapshot, &desired)?;
        let expected_root_hash = expected_runtime_root_hash_from_commitment(
            commitment,
            ProjectionMeta {
                revision: state.version,
                state_hash: state_hash.clone(),
                head_event_id: head_event_id.map(str::to_string),
                updated_at,
            },
        )?;
        let actual_root_hash = if !operations.is_empty() {
            let basis = mutation_basis_from_snapshot(&snapshot)?;
            let patch = apply_runtime_operations_to_basis(context_id, &basis, &operations)?;
            let root_hash = patch.root_hash.clone();
            persist_patch(
                transaction,
                context_id,
                &patch,
                &ProjectionMeta {
                    revision: state.version,
                    state_hash: state_hash.clone(),
                    head_event_id: head_event_id.map(str::to_string),
                    updated_at,
                },
            )
            .await?;
            root_hash
        } else {
            snapshot.root_hash
        };
        if actual_root_hash != expected_root_hash {
            return Err(ContextDbError::Precondition(format!(
                "broad Context synchronization produced root '{actual_root_hash}' but its fenced projection requires '{expected_root_hash}'"
            )));
        }
        if operations.is_empty() {
            persist_runtime_head(
                transaction,
                context_id,
                state.version,
                &state_hash,
                head_event_id,
                updated_at,
            )
            .await?;
        }
        Ok(ContextStateRecord {
            context_id: context_id.to_string(),
            revision: state.version,
            state: state.clone(),
            state_hash,
            head_event_id: head_event_id.map(str::to_string),
            updated_at,
        })
    }

    pub(crate) async fn apply_mutation_plan_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        plan: &ContextMutationPlan,
        next_state: &crate::context_state::MindState,
        next_commitment: &ContextStateCommitment,
        head_event_id: &str,
        updated_at: DateTime<Utc>,
    ) -> ContextDbResult<ContextStateHead> {
        plan.validate_shape().map_err(ContextDbError::Invalid)?;
        if next_state.version != plan.next_revision
            || next_commitment.revision() != plan.next_revision
            || next_commitment.state_hash() != plan.next_state_hash
        {
            return Err(ContextDbError::Precondition(
                "native next state commitment differs from its Context Mutation fence".to_string(),
            ));
        }
        let next_head = ProjectionMeta {
            revision: plan.next_revision,
            state_hash: plan.next_state_hash.clone(),
            head_event_id: Some(head_event_id.to_string()),
            updated_at,
        };
        let expected_root_hash =
            expected_runtime_root_hash_from_commitment(next_commitment, next_head.clone())?;
        if matches!(
            plan.mutations.as_slice(),
            [ContextStateMutation::ReplaceMind { .. }]
        ) {
            let ContextStateMutation::ReplaceMind { state: replacement } = &plan.mutations[0]
            else {
                unreachable!("ReplaceMind shape was checked above")
            };
            if replacement != next_state {
                return Err(ContextDbError::Precondition(
                    "ReplaceMind body differs from the fenced native next state".to_string(),
                ));
            }
            if crate::context_db_fork::postgres::is_fork(transaction, &plan.context_id).await? {
                let snapshot = self
                    .load_runtime_snapshot_for_update(transaction, &plan.context_id)
                    .await?
                    .ok_or_else(|| ContextDbError::NotFound(plan.context_id.clone()))?;
                let next = crate::context_db_runtime::materialize_context_state_snapshot(
                    &plan.context_id,
                    next_state,
                    next_commitment,
                    Some(head_event_id),
                    updated_at,
                )?;
                let diff = crate::context_db_fork::replacement_patch(
                    &snapshot,
                    next,
                    plan,
                    &expected_root_hash,
                )?;
                crate::context_db_fork::postgres::apply(
                    transaction,
                    &plan.context_id,
                    &diff,
                    &updated_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
                )
                .await?;
                persist_runtime_head(
                    transaction,
                    &plan.context_id,
                    plan.next_revision,
                    &plan.next_state_hash,
                    Some(head_event_id),
                    updated_at,
                )
                .await?;
                return Ok(ContextStateHead {
                    context_id: plan.context_id.clone(),
                    revision: plan.next_revision,
                    state_hash: plan.next_state_hash.clone(),
                    head_event_id: Some(head_event_id.into()),
                    updated_at,
                });
            }
            let committed = self
                .sync_context_state_in_transaction(
                    transaction,
                    &plan.context_id,
                    replacement,
                    next_commitment,
                    Some(head_event_id),
                    updated_at,
                )
                .await?;
            return Ok(ContextStateHead {
                context_id: committed.context_id,
                revision: committed.revision,
                state_hash: committed.state_hash,
                head_event_id: committed.head_event_id,
                updated_at: committed.updated_at,
            });
        }

        let basis = self.load_runtime_mutation_basis(transaction, plan).await?;
        let meta = decode_projection_meta(&basis.mutation.meta_node.body_sexpr)?;
        if meta.revision != plan.expected_revision || meta.state_hash != plan.expected_state_hash {
            return Err(ContextDbError::Conflict {
                context_id: plan.context_id.clone(),
                expected: plan.expected_revision,
                actual: meta.revision,
            });
        }
        let operations = compile_runtime_operations(
            plan,
            &next_head,
            &basis.mutation.meta_node,
            &basis.mutation.nodes,
        )?;
        let patch =
            apply_runtime_operations_to_basis(&plan.context_id, &basis.mutation, &operations)?;
        if patch.state_hash != plan.next_state_hash {
            return Err(ContextDbError::Precondition(format!(
                "Context Mutation commits native state '{}' but its next-state fence requires '{}'",
                patch.state_hash, plan.next_state_hash
            )));
        }
        if patch.root_hash != expected_root_hash {
            return Err(ContextDbError::Precondition(format!(
                "Context Mutation produced root '{}' but its fenced projection requires '{}'",
                patch.root_hash, expected_root_hash
            )));
        }
        if patch.root_hash == basis.root_hash {
            return Err(ContextDbError::Precondition(
                "Context Mutation advanced metadata without changing the authoritative root hash"
                    .to_string(),
            ));
        }
        if crate::context_db_fork::postgres::is_fork(transaction, &plan.context_id).await? {
            crate::context_db_fork::postgres::apply(
                transaction,
                &plan.context_id,
                &patch,
                &updated_at.to_rfc3339_opts(SecondsFormat::Nanos, true),
            )
            .await?;
            persist_runtime_head(
                transaction,
                &plan.context_id,
                plan.next_revision,
                &plan.next_state_hash,
                Some(head_event_id),
                updated_at,
            )
            .await?;
        } else {
            persist_patch(transaction, &plan.context_id, &patch, &next_head).await?;
        }
        Ok(ContextStateHead {
            context_id: plan.context_id.clone(),
            revision: plan.next_revision,
            state_hash: plan.next_state_hash.clone(),
            head_event_id: Some(head_event_id.to_string()),
            updated_at,
        })
    }

    pub(crate) async fn load_context_state_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
    ) -> ContextDbResult<Option<ContextStateRecord>> {
        self.load_runtime_snapshot_in_transaction(transaction, context_id)
            .await?
            .map(|snapshot| decode_context_state(&snapshot))
            .transpose()
    }

    /// Loads one authoritative Runtime snapshot with one PostgreSQL statement.
    /// The query observes Context metadata and every Node from the same MVCC
    /// statement snapshot, so a surrounding read-only transaction would add
    /// two network round trips without strengthening consistency.
    pub(crate) async fn load_context_state(
        &self,
        context_id: &str,
    ) -> ContextDbResult<Option<ContextStateRecord>> {
        load_runtime_snapshot_consistent(&self.pool, context_id)
            .await?
            .map(|snapshot| decode_context_state(&snapshot))
            .transpose()
    }

    pub(crate) async fn load_context_state_head(
        &self,
        context_id: &str,
    ) -> ContextDbResult<Option<ContextStateHead>> {
        let row = sqlx::query(
            r#"SELECT context_id, revision, state_hash, head_event_id, updated_at
               FROM contextdb_runtime_heads
               WHERE context_id = $1"#,
        )
        .bind(context_id)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(parse_pg_runtime_head_row).transpose()
    }

    pub(crate) async fn load_context_frame_graph(
        &self,
        context_id: &str,
    ) -> ContextDbResult<Option<ContextFrameGraphRecord>> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *transaction)
            .await?;
        let head_row = sqlx::query(
            r#"SELECT context_id, revision, state_hash, head_event_id, updated_at
               FROM contextdb_runtime_heads
               WHERE context_id = $1"#,
        )
        .bind(context_id)
        .fetch_optional(&mut *transaction)
        .await?;
        let Some(head_row) = head_row else {
            transaction.commit().await?;
            return Ok(None);
        };
        let head = parse_pg_runtime_head_row(&head_row)?;

        let collection_parents = [FRAMES_NODE_ID, RELATIONS_NODE_ID, RETIRING_NODE_ID];
        let collection_rows = sqlx::query_as::<_, (String, String, String, String)>(
            r#"SELECT node_id, parent_id, body_sexpr, content_hash
               FROM contextdb_resolved_nodes
               WHERE context_id = $1 AND parent_id = ANY($2)
               ORDER BY parent_id, order_key, node_id"#,
        )
        .bind(context_id)
        .bind(&collection_parents[..])
        .fetch_all(&mut *transaction)
        .await?;

        let (frames, relations, retiring) =
            decode_frame_graph_collections(context_id, collection_rows)?;
        let mut retired_frame_ids = BTreeSet::new();
        if !frames.is_empty() {
            let mut retired_node_ids = Vec::with_capacity(frames.len());
            for frame in &frames {
                retired_node_ids.push(runtime_node_id(ContextCollection::Retired, &frame.id)?);
            }
            for chunk in retired_node_ids.chunks(500) {
                let retired_rows = sqlx::query_as::<_, (String, String, String)>(
                    r#"SELECT node_id, body_sexpr, content_hash
                       FROM contextdb_resolved_nodes
                       WHERE context_id = $1 AND parent_id = $2 AND node_id = ANY($3)"#,
                )
                .bind(context_id)
                .bind(RETIRED_NODE_ID)
                .bind(chunk)
                .fetch_all(&mut *transaction)
                .await?;
                collect_verified_retired_frame_ids(
                    context_id,
                    retired_rows,
                    &mut retired_frame_ids,
                )?;
            }
        }
        transaction.commit().await?;

        Ok(Some(ContextFrameGraphRecord {
            context_id: head.context_id,
            revision: head.revision,
            state_hash: head.state_hash,
            frames,
            relations,
            retiring,
            retired_frame_ids,
        }))
    }

    pub(crate) async fn load_context_state_heads_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_ids: &[String],
    ) -> ContextDbResult<Vec<ContextStateHead>> {
        if context_ids.is_empty() {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            r#"SELECT context_id, revision, state_hash, head_event_id, updated_at
               FROM contextdb_runtime_heads
               WHERE context_id = ANY($1)"#,
        )
        .bind(context_ids)
        .fetch_all(&mut **transaction)
        .await?;
        let mut heads = rows
            .iter()
            .map(parse_pg_runtime_head_row)
            .collect::<ContextDbResult<Vec<_>>>()?;
        heads.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.context_id.cmp(&right.context_id))
        });
        Ok(heads)
    }

    pub(crate) async fn load_context_ids_page_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        after_context_id: Option<&str>,
        limit: usize,
    ) -> ContextDbResult<Vec<String>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(limit).map_err(|_| {
            ContextDbError::Invalid("Context page limit exceeds PostgreSQL BIGINT".to_string())
        })?;
        let rows = if let Some(after_context_id) = after_context_id {
            sqlx::query_scalar::<_, String>(
                "SELECT context_id FROM contextdb_contexts WHERE context_id > $1 ORDER BY context_id ASC LIMIT $2",
            )
            .bind(after_context_id)
            .bind(limit)
            .fetch_all(&mut **transaction)
            .await?
        } else {
            sqlx::query_scalar::<_, String>(
                "SELECT context_id FROM contextdb_contexts ORDER BY context_id ASC LIMIT $1",
            )
            .bind(limit)
            .fetch_all(&mut **transaction)
            .await?
        };
        Ok(rows)
    }

    pub(crate) async fn load_retired_event_ids_page_for_context_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        after_cursor: Option<(i64, &str)>,
        limit: usize,
    ) -> ContextDbResult<Vec<(i64, String, String)>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(limit).map_err(|_| {
            ContextDbError::Invalid(
                "Retired event page limit exceeds PostgreSQL BIGINT".to_string(),
            )
        })?;
        let rows = if let Some((after_order_key, after_node_id)) = after_cursor {
            sqlx::query_as::<_, (i64, String, String)>(
                r#"SELECT order_key, node_id, body_sexpr
                   FROM contextdb_resolved_nodes
                   WHERE context_id = $1 AND parent_id = $2
                     AND (order_key, node_id) > ($3, $4)
                   ORDER BY order_key ASC, node_id ASC
                   LIMIT $5"#,
            )
            .bind(context_id)
            .bind(RETIRED_NODE_ID)
            .bind(after_order_key)
            .bind(after_node_id)
            .bind(limit)
            .fetch_all(&mut **transaction)
            .await?
        } else {
            sqlx::query_as::<_, (i64, String, String)>(
                r#"SELECT order_key, node_id, body_sexpr
                   FROM contextdb_resolved_nodes
                   WHERE context_id = $1 AND parent_id = $2
                   ORDER BY order_key ASC, node_id ASC
                   LIMIT $3"#,
            )
            .bind(context_id)
            .bind(RETIRED_NODE_ID)
            .bind(limit)
            .fetch_all(&mut **transaction)
            .await?
        };
        rows.into_iter()
            .map(|(order_key, node_id, body_sexpr)| {
                Ok((order_key, node_id, decode_retired_event_id(&body_sexpr)?))
            })
            .collect()
    }

    pub(crate) async fn is_event_retired_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        event_id: &str,
    ) -> ContextDbResult<bool> {
        let node_id = runtime_node_id(ContextCollection::Retired, event_id)?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM contextdb_resolved_nodes WHERE context_id = $1 AND node_id = $2 AND parent_id = $3)",
        )
        .bind(context_id)
        .bind(&node_id)
        .bind(RETIRED_NODE_ID)
        .fetch_one(&mut **transaction)
        .await?;
        Ok(exists)
    }

    pub(crate) async fn load_retiring_entry_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        frame_id: &str,
    ) -> ContextDbResult<Option<crate::context_state::FrameRetirement>> {
        let node_id = runtime_node_id(ContextCollection::Retiring, frame_id)?;
        let body_sexpr: Option<String> = sqlx::query_scalar(
            "SELECT body_sexpr FROM contextdb_resolved_nodes WHERE context_id = $1 AND node_id = $2 AND parent_id = $3",
        )
        .bind(context_id)
        .bind(&node_id)
        .bind(RETIRING_NODE_ID)
        .fetch_optional(&mut **transaction)
        .await?;
        body_sexpr
            .map(
                |body| match decode_context_value(&body, ContextCollection::Retiring) {
                    Ok(ContextNodeValue::Retiring(entry)) => Ok(entry),
                    Ok(_) => Err(ContextDbError::Corrupt(
                        "Retiring collection decoded another value".to_string(),
                    )),
                    Err(err) => Err(ContextDbError::Corrupt(err)),
                },
            )
            .transpose()
    }

    async fn load_collection_nodes_byte_bounded_page_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        parent_id: &str,
        after_cursor: Option<(i64, &str)>,
        max_rows: usize,
        max_bytes: usize,
    ) -> ContextDbResult<Vec<(i64, String, String)>> {
        if max_rows == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(max_rows).map_err(|_| {
            ContextDbError::Invalid("Collection page limit exceeds PostgreSQL BIGINT".to_string())
        })?;
        let sizes = if let Some((after_order_key, after_node_id)) = after_cursor {
            sqlx::query_as::<_, (i64, String, i64)>(
                r#"SELECT order_key, node_id, COALESCE(octet_length(body_sexpr), 0)::BIGINT
                   FROM contextdb_resolved_nodes
                   WHERE context_id = $1 AND parent_id = $2
                     AND (order_key, node_id) > ($3, $4)
                   ORDER BY order_key ASC, node_id ASC
                   LIMIT $5"#,
            )
            .bind(context_id)
            .bind(parent_id)
            .bind(after_order_key)
            .bind(after_node_id)
            .bind(limit)
            .fetch_all(&mut **transaction)
            .await?
        } else {
            sqlx::query_as::<_, (i64, String, i64)>(
                r#"SELECT order_key, node_id, COALESCE(octet_length(body_sexpr), 0)::BIGINT
                   FROM contextdb_resolved_nodes
                   WHERE context_id = $1 AND parent_id = $2
                   ORDER BY order_key ASC, node_id ASC
                   LIMIT $3"#,
            )
            .bind(context_id)
            .bind(parent_id)
            .bind(limit)
            .fetch_all(&mut **transaction)
            .await?
        };
        if sizes.is_empty() {
            return Ok(Vec::new());
        }
        let mut total_bytes: usize = 0;
        let mut cutoff: Option<(i64, String)> = None;
        for (order_key, node_id, byte_len) in sizes {
            let entry_bytes = usize::try_from(byte_len.max(0)).unwrap_or(usize::MAX);
            if entry_bytes > crate::context_db::MAX_TRANSACTION_BODY_BYTES {
                return Err(ContextDbError::Precondition(format!(
                    "Context '{context_id}' Node '{node_id}' exceeds the single-Node read budget"
                )));
            }
            if cutoff.is_some() && total_bytes.saturating_add(entry_bytes) > max_bytes {
                break;
            }
            total_bytes = total_bytes.saturating_add(entry_bytes);
            cutoff = Some((order_key, node_id));
        }
        let (cut_order_key, cut_node_id) = cutoff.expect("non-empty sizes yields cutoff");
        let rows = if let Some((after_order_key, after_node_id)) = after_cursor {
            sqlx::query_as::<_, (i64, String, String)>(
                r#"SELECT order_key, node_id, body_sexpr
                   FROM contextdb_resolved_nodes
                   WHERE context_id = $1 AND parent_id = $2
                     AND (order_key, node_id) > ($3, $4)
                     AND (order_key, node_id) <= ($5, $6)
                   ORDER BY order_key ASC, node_id ASC"#,
            )
            .bind(context_id)
            .bind(parent_id)
            .bind(after_order_key)
            .bind(after_node_id)
            .bind(cut_order_key)
            .bind(&cut_node_id)
            .fetch_all(&mut **transaction)
            .await?
        } else {
            sqlx::query_as::<_, (i64, String, String)>(
                r#"SELECT order_key, node_id, body_sexpr
                   FROM contextdb_resolved_nodes
                   WHERE context_id = $1 AND parent_id = $2
                     AND (order_key, node_id) <= ($3, $4)
                   ORDER BY order_key ASC, node_id ASC"#,
            )
            .bind(context_id)
            .bind(parent_id)
            .bind(cut_order_key)
            .bind(&cut_node_id)
            .fetch_all(&mut **transaction)
            .await?
        };
        Ok(rows)
    }

    pub(crate) async fn load_frame_nodes_byte_bounded_page_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        after_cursor: Option<(i64, &str)>,
        max_rows: usize,
        max_bytes: usize,
    ) -> ContextDbResult<Vec<(i64, String, crate::orchestrator::context::ContextFrame)>> {
        let rows = self
            .load_collection_nodes_byte_bounded_page_in_transaction(
                transaction,
                context_id,
                FRAMES_NODE_ID,
                after_cursor,
                max_rows,
                max_bytes,
            )
            .await?;
        rows.into_iter()
            .map(|(order_key, node_id, body_sexpr)| {
                let ContextNodeValue::Frame(frame) =
                    decode_context_value(&body_sexpr, ContextCollection::Frame)
                        .map_err(ContextDbError::Corrupt)?
                else {
                    return Err(ContextDbError::Corrupt(
                        "Frame collection decoded another value".to_string(),
                    ));
                };
                Ok((order_key, node_id, frame))
            })
            .collect()
    }

    pub(crate) async fn load_relations_byte_bounded_page_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
        after_cursor: Option<(i64, &str)>,
        max_rows: usize,
        max_bytes: usize,
    ) -> ContextDbResult<Vec<(i64, String, crate::orchestrator::context::ContextRelation)>> {
        let rows = self
            .load_collection_nodes_byte_bounded_page_in_transaction(
                transaction,
                context_id,
                RELATIONS_NODE_ID,
                after_cursor,
                max_rows,
                max_bytes,
            )
            .await?;
        rows.into_iter()
            .map(|(order_key, node_id, body_sexpr)| {
                let ContextNodeValue::Relation(relation) =
                    decode_context_value(&body_sexpr, ContextCollection::Relation)
                        .map_err(ContextDbError::Corrupt)?
                else {
                    return Err(ContextDbError::Corrupt(
                        "Relation collection decoded another value".to_string(),
                    ));
                };
                Ok((order_key, node_id, relation))
            })
            .collect()
    }

    /// Decodes one statement-consistent ContextDB AST directly into the
    /// backend-neutral ContextStore read model. Runtime hot reads must use
    /// this entry point rather than reconstructing the legacy JSON projection.
    pub(crate) fn decode_context_state_snapshot_value(
        &self,
        value: serde_json::Value,
    ) -> ContextDbResult<Option<ContextStateRecord>> {
        serde_json::from_value::<Option<RuntimeContextSnapshot>>(value)?
            .map(|snapshot| {
                validate_runtime_snapshot(&snapshot)?;
                decode_context_state(&snapshot)
            })
            .transpose()
    }

    async fn load_runtime_snapshot_in_transaction(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
    ) -> ContextDbResult<Option<RuntimeContextSnapshot>> {
        load_runtime_snapshot(transaction, context_id, false).await
    }

    async fn load_runtime_snapshot_for_update(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        context_id: &str,
    ) -> ContextDbResult<Option<RuntimeContextSnapshot>> {
        load_runtime_snapshot(transaction, context_id, true).await
    }

    async fn load_runtime_mutation_basis(
        &self,
        transaction: &mut sqlx::Transaction<'_, Postgres>,
        plan: &ContextMutationPlan,
    ) -> ContextDbResult<LockedRuntimeBasis> {
        let context = sqlx::query(
            r#"SELECT revision, root_node_id, root_hash, schema_version
               FROM contextdb_contexts
               WHERE context_id = $1 FOR UPDATE"#,
        )
        .bind(&plan.context_id)
        .fetch_optional(&mut **transaction)
        .await?
        .ok_or_else(|| ContextDbError::NotFound(format!("Context '{}'", plan.context_id)))?;
        validate_schema_version(&context, &plan.context_id)?;
        let context_revision = positive_u64(&context, "revision", "Context revision")?;
        let root_node_id = context.get::<String, _>("root_node_id");
        let root_hash = context.get::<String, _>("root_hash");
        if root_node_id != ROOT_NODE_ID {
            return Err(ContextDbError::Corrupt(format!(
                "Runtime Context '{}' has unexpected root Node '{root_node_id}'",
                plan.context_id
            )));
        }

        let mut node_ids = BTreeSet::from([ROOT_NODE_ID.to_string(), META_NODE_ID.to_string()]);
        let mut collection_parents = BTreeSet::new();
        let mut fully_loaded_parents = BTreeSet::new();
        for mutation in &plan.mutations {
            match mutation {
                ContextStateMutation::Upsert { value, .. } => {
                    let collection = value.collection();
                    let logical_id = value.logical_id();
                    node_ids.insert(runtime_node_id(collection, &logical_id)?);
                    collection_parents
                        .insert(runtime_collection_spec(collection)?.parent_id.to_string());
                }
                ContextStateMutation::Remove {
                    collection,
                    logical_id,
                } => {
                    node_ids.insert(runtime_node_id(*collection, logical_id)?);
                    collection_parents
                        .insert(runtime_collection_spec(*collection)?.parent_id.to_string());
                }
                ContextStateMutation::SetOrder { collection, .. } => {
                    let parent_id = runtime_collection_spec(*collection)?.parent_id.to_string();
                    collection_parents.insert(parent_id.clone());
                    // Reordering can persist any member of the collection, so
                    // every affected payload must remain available. Ordinary
                    // upsert/remove operations need sibling hashes only.
                    fully_loaded_parents.insert(parent_id);
                }
                ContextStateMutation::ReplaceMind { .. } => {
                    return Err(ContextDbError::Invalid(
                        "ReplaceMind must use the broad replacement path".to_string(),
                    ));
                }
            }
        }

        let fully_loaded_node_ids = node_ids
            .iter()
            .cloned()
            .chain(collection_parents.iter().cloned())
            .collect::<Vec<_>>();
        let fully_loaded_parents = fully_loaded_parents
            .into_iter()
            // A removed subtree's descendants must retain their bodies if a
            // future Runtime schema grows below today's leaf collections.
            .chain(node_ids.iter().cloned())
            .collect::<Vec<_>>();

        let rows = sqlx::query(
            r#"SELECT node_id, parent_id, order_key, owner_domain, node_revision,
                      CASE WHEN node_id = ANY($5) OR parent_id = ANY($6)
                           THEN body_sexpr ELSE NULL END AS body_sexpr,
                      CASE WHEN node_id = ANY($5) OR parent_id = ANY($6)
                           THEN content_hash ELSE NULL END AS content_hash,
                      subtree_hash
               FROM contextdb_resolved_nodes
               WHERE context_id = $1
                 AND (node_id = ANY($2)
                      OR parent_id = $3
                      OR parent_id = ANY($4)
                      OR parent_id = ANY($2))
               ORDER BY parent_id, order_key, node_id"#,
        )
        .bind(&plan.context_id)
        .bind(node_ids.iter().cloned().collect::<Vec<_>>())
        .bind(ROOT_NODE_ID)
        .bind(collection_parents.iter().cloned().collect::<Vec<_>>())
        .bind(&fully_loaded_node_ids)
        .bind(&fully_loaded_parents)
        .fetch_all(&mut **transaction)
        .await?;
        let mut hash_only_node_ids = BTreeSet::new();
        let mut nodes = HashMap::with_capacity(rows.len());
        for row in &rows {
            let node_id = row.get::<String, _>("node_id");
            let body_sexpr = row.get::<Option<String>, _>("body_sexpr");
            let content_hash = row.get::<Option<String>, _>("content_hash");
            let payload_loaded = body_sexpr.is_some() && content_hash.is_some();
            if body_sexpr.is_some() != content_hash.is_some() {
                return Err(ContextDbError::Corrupt(format!(
                    "Runtime Context '{}' Node '{node_id}' returned a partial payload",
                    plan.context_id
                )));
            }
            if !payload_loaded {
                hash_only_node_ids.insert(node_id.clone());
            }
            let node = ContextNodeRecord {
                node_id: node_id.clone(),
                parent_id: row.get("parent_id"),
                order_key: row.get("order_key"),
                owner_domain: AuthorityDomain::from_storage(&row.get::<String, _>("owner_domain"))?,
                node_revision: positive_u64(row, "node_revision", "Node revision")?,
                body_sexpr: body_sexpr.unwrap_or_default(),
                content_hash: content_hash.unwrap_or_default(),
                subtree_hash: row.get("subtree_hash"),
            };
            if nodes.insert(node_id.clone(), node).is_some() {
                return Err(ContextDbError::Corrupt(format!(
                    "Runtime Context '{}' contains duplicate Node '{node_id}'",
                    plan.context_id
                )));
            }
        }
        let meta_node = nodes.remove(META_NODE_ID).ok_or_else(|| {
            ContextDbError::Corrupt(format!(
                "Runtime Context '{}' is missing projection metadata",
                plan.context_id
            ))
        })?;
        if hash_only_node_ids.remove(META_NODE_ID) {
            return Err(ContextDbError::Corrupt(format!(
                "Runtime Context '{}' projection metadata was not fully loaded",
                plan.context_id
            )));
        }
        let root = nodes.get(ROOT_NODE_ID).ok_or_else(|| {
            ContextDbError::Corrupt(format!(
                "Runtime Context '{}' is missing its root Node",
                plan.context_id
            ))
        })?;
        if root.parent_id.is_some()
            || root.owner_domain != AuthorityDomain::RuntimeControl
            || root.body_sexpr != super::context_db_runtime::ROOT_BODY
            || root.subtree_hash != root_hash
        {
            return Err(ContextDbError::Corrupt(format!(
                "Runtime Context '{}' has an invalid root Node",
                plan.context_id
            )));
        }
        Ok(LockedRuntimeBasis {
            root_hash,
            mutation: RuntimeMutationBasis {
                context_revision,
                meta_node,
                nodes,
                hash_only_node_ids,
            },
        })
    }
}

async fn load_runtime_snapshot(
    transaction: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    for_update: bool,
) -> ContextDbResult<Option<RuntimeContextSnapshot>> {
    if !for_update {
        return load_runtime_snapshot_consistent(&mut **transaction, context_id).await;
    }
    let Some(context) = sqlx::query(
        r#"SELECT revision, root_node_id, root_hash, schema_version
           FROM contextdb_contexts
           WHERE context_id = $1 FOR UPDATE"#,
    )
    .bind(context_id)
    .fetch_optional(&mut **transaction)
    .await?
    else {
        return Ok(None);
    };
    validate_schema_version(&context, context_id)?;
    let rows = sqlx::query(
        r#"SELECT node_id, parent_id, order_key, owner_domain, node_revision,
                  body_sexpr, content_hash, subtree_hash
           FROM contextdb_resolved_nodes
           WHERE context_id = $1
           ORDER BY parent_id, order_key, node_id"#,
    )
    .bind(context_id)
    .fetch_all(&mut **transaction)
    .await?;
    if rows.is_empty() {
        return Err(ContextDbError::Corrupt(format!(
            "Context '{context_id}' contains no root Node"
        )));
    }
    let snapshot = RuntimeContextSnapshot {
        context_id: context_id.to_string(),
        revision: positive_u64(&context, "revision", "Context revision")?,
        root_node_id: context.get("root_node_id"),
        root_hash: context.get("root_hash"),
        nodes: rows
            .iter()
            .map(node_from_row)
            .collect::<ContextDbResult<Vec<_>>>()?,
    };
    validate_runtime_snapshot(&snapshot)?;
    Ok(Some(snapshot))
}

/// Reads Context metadata and every AST Node from one PostgreSQL statement.
/// Under READ COMMITTED, splitting these into two statements can observe two
/// different committed versions and falsely report corruption during a valid
/// concurrent commit. This mirrors the existing legacy projection safeguard.
async fn load_runtime_snapshot_consistent<'e, E>(
    executor: E,
    context_id: &str,
) -> ContextDbResult<Option<RuntimeContextSnapshot>>
where
    E: Executor<'e, Database = Postgres>,
{
    load_runtime_snapshot_consistent_from_tables(executor, None, "contextdb_", context_id).await
}

async fn load_runtime_snapshot_consistent_from_tables<'e, E>(
    executor: E,
    schema: Option<&str>,
    table_prefix: &str,
    context_id: &str,
) -> ContextDbResult<Option<RuntimeContextSnapshot>>
where
    E: Executor<'e, Database = Postgres>,
{
    let (contexts_table, nodes_table) = match table_prefix {
        "contextdb_" => ("contextdb_contexts", "contextdb_resolved_nodes"),
        "experimental_contextdb_" => (
            "experimental_contextdb_contexts",
            "experimental_contextdb_nodes",
        ),
        other => {
            return Err(ContextDbError::Invalid(format!(
                "unsupported ContextDB table prefix '{other}'"
            )));
        }
    };
    let qualify = |table: &str| match schema {
        Some(schema) => format!("\"{}\".\"{}\"", schema.replace('"', "\"\""), table),
        None => table.to_string(),
    };
    let rows = sqlx::query(&format!(
        r#"SELECT context.revision AS context_revision,
                  context.root_node_id, context.root_hash,
                  context.schema_version,
                  node.node_id, node.parent_id, node.order_key,
                  node.owner_domain, node.node_revision, node.body_sexpr,
                  node.content_hash, node.subtree_hash
           FROM {} context
           LEFT JOIN {} node
             ON node.context_id = context.context_id
           WHERE context.context_id = $1
           ORDER BY node.parent_id, node.order_key, node.node_id"#,
        qualify(contexts_table),
        qualify(nodes_table),
    ))
    .bind(context_id)
    .fetch_all(executor)
    .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    if first.get::<Option<String>, _>("node_id").is_none() {
        return Err(ContextDbError::Corrupt(format!(
            "Context '{context_id}' contains no root Node"
        )));
    }
    validate_schema_version(first, context_id)?;
    let snapshot = RuntimeContextSnapshot {
        context_id: context_id.to_string(),
        revision: u64::try_from(first.get::<i64, _>("context_revision"))
            .map_err(|_| ContextDbError::Corrupt("invalid Context revision".to_string()))?,
        root_node_id: first.get("root_node_id"),
        root_hash: first.get("root_hash"),
        nodes: rows
            .iter()
            .map(|row| {
                Ok(ContextNodeRecord {
                    node_id: row.get::<Option<String>, _>("node_id").ok_or_else(|| {
                        ContextDbError::Corrupt("missing Node identity".to_string())
                    })?,
                    parent_id: row.get("parent_id"),
                    order_key: row
                        .get::<Option<i64>, _>("order_key")
                        .ok_or_else(|| ContextDbError::Corrupt("missing Node order".to_string()))?,
                    owner_domain: AuthorityDomain::from_storage(
                        &row.get::<Option<String>, _>("owner_domain")
                            .ok_or_else(|| {
                                ContextDbError::Corrupt("missing Node authority domain".to_string())
                            })?,
                    )?,
                    node_revision: u64::try_from(
                        row.get::<Option<i64>, _>("node_revision").ok_or_else(|| {
                            ContextDbError::Corrupt("missing Node revision".to_string())
                        })?,
                    )
                    .map_err(|_| ContextDbError::Corrupt("invalid Node revision".to_string()))?,
                    body_sexpr: row
                        .get::<Option<String>, _>("body_sexpr")
                        .ok_or_else(|| ContextDbError::Corrupt("missing Node body".to_string()))?,
                    content_hash: row.get::<Option<String>, _>("content_hash").ok_or_else(
                        || ContextDbError::Corrupt("missing Node content hash".to_string()),
                    )?,
                    subtree_hash: row.get::<Option<String>, _>("subtree_hash").ok_or_else(
                        || ContextDbError::Corrupt("missing Node subtree hash".to_string()),
                    )?,
                })
            })
            .collect::<ContextDbResult<Vec<_>>>()?,
    };
    validate_runtime_snapshot(&snapshot)?;
    Ok(Some(snapshot))
}

fn mutation_basis_from_snapshot(
    snapshot: &RuntimeContextSnapshot,
) -> ContextDbResult<RuntimeMutationBasis> {
    let mut nodes = snapshot
        .nodes
        .iter()
        .cloned()
        .map(|node| (node.node_id.clone(), node))
        .collect::<HashMap<_, _>>();
    let meta_node = nodes.remove(META_NODE_ID).ok_or_else(|| {
        ContextDbError::Corrupt(format!(
            "Runtime Context '{}' is missing projection metadata",
            snapshot.context_id
        ))
    })?;
    Ok(RuntimeMutationBasis {
        context_revision: snapshot.revision,
        meta_node,
        nodes,
        hash_only_node_ids: BTreeSet::new(),
    })
}

fn decode_projection_meta(body: &str) -> ContextDbResult<ProjectionMeta> {
    decode_context_head(body).map_err(ContextDbError::Corrupt)
}

async fn persist_runtime_head(
    transaction: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    revision: u64,
    state_hash: &str,
    head_event_id: Option<&str>,
    updated_at: DateTime<Utc>,
) -> ContextDbResult<()> {
    sqlx::query(
        r#"INSERT INTO contextdb_runtime_heads
           (context_id, revision, state_hash, head_event_id, updated_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT(context_id) DO UPDATE SET
             revision = EXCLUDED.revision,
             state_hash = EXCLUDED.state_hash,
             head_event_id = EXCLUDED.head_event_id,
             updated_at = EXCLUDED.updated_at"#,
    )
    .bind(context_id)
    .bind(i64::try_from(revision).map_err(|_| {
        ContextDbError::Invalid("Mind revision exceeds PostgreSQL BIGINT".to_string())
    })?)
    .bind(state_hash)
    .bind(head_event_id)
    .bind(updated_at.to_rfc3339_opts(SecondsFormat::Nanos, true))
    .execute(&mut **transaction)
    .await?;
    Ok(())
}

async fn persist_patch(
    transaction: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    patch: &RuntimeStoragePatch,
    head: &ProjectionMeta,
) -> ContextDbResult<()> {
    if !patch.deleted_node_ids.is_empty() {
        let deleted = sqlx::query(
            r#"DELETE FROM contextdb_nodes
               WHERE context_id = $1 AND node_id = ANY($2)"#,
        )
        .bind(context_id)
        .bind(&patch.deleted_node_ids)
        .execute(&mut **transaction)
        .await?;
        if usize::try_from(deleted.rows_affected()).ok() != Some(patch.deleted_node_ids.len()) {
            return Err(ContextDbError::Precondition(
                "a Runtime Context Node disappeared during fenced deletion".to_string(),
            ));
        }
    }
    insert_nodes(transaction, context_id, &patch.inserted_nodes).await?;
    update_nodes(transaction, context_id, &patch.updated_nodes).await?;
    let changed = sqlx::query(
        r#"WITH changed_context AS (
             UPDATE contextdb_contexts
                SET revision = $1, root_hash = $2, updated_at = $3
              WHERE context_id = $4 AND revision = $5
              RETURNING context_id
           )
           INSERT INTO contextdb_runtime_heads
             (context_id, revision, state_hash, head_event_id, updated_at)
           SELECT context_id, $6, $7, $8, $3 FROM changed_context
           ON CONFLICT(context_id) DO UPDATE SET
             revision = EXCLUDED.revision,
             state_hash = EXCLUDED.state_hash,
             head_event_id = EXCLUDED.head_event_id,
             updated_at = EXCLUDED.updated_at"#,
    )
    .bind(i64::try_from(patch.next_context_revision).map_err(|_| {
        ContextDbError::Invalid("Context revision exceeds PostgreSQL BIGINT".to_string())
    })?)
    .bind(&patch.root_hash)
    .bind(head.updated_at.to_rfc3339_opts(SecondsFormat::Nanos, true))
    .bind(context_id)
    .bind(i64::try_from(patch.expected_context_revision).map_err(|_| {
        ContextDbError::Invalid("Context revision exceeds PostgreSQL BIGINT".to_string())
    })?)
    .bind(i64::try_from(head.revision).map_err(|_| {
        ContextDbError::Invalid("Mind revision exceeds PostgreSQL BIGINT".to_string())
    })?)
    .bind(&head.state_hash)
    .bind(&head.head_event_id)
    .execute(&mut **transaction)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(ContextDbError::Precondition(
            "Runtime Context revision changed during its locked mutation".to_string(),
        ));
    }
    Ok(())
}

async fn insert_nodes(
    transaction: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    nodes: &[ContextNodeRecord],
) -> ContextDbResult<()> {
    if nodes.is_empty() {
        return Ok(());
    }
    let encoded = nodes
        .iter()
        .map(|node| {
            Ok((
                node,
                i64::try_from(node.node_revision).map_err(|_| {
                    ContextDbError::Invalid("Node revision exceeds PostgreSQL BIGINT".to_string())
                })?,
            ))
        })
        .collect::<ContextDbResult<Vec<_>>>()?;
    for chunk in encoded.chunks(MAX_BULK_NODES) {
        let mut query = QueryBuilder::<Postgres>::new(
            r#"INSERT INTO contextdb_nodes
               (context_id, node_id, parent_id, order_key, owner_domain,
                node_revision, body_sexpr, content_hash, subtree_hash) "#,
        );
        query.push_values(chunk, |mut row, (node, node_revision)| {
            row.push_bind(context_id)
                .push_bind(&node.node_id)
                .push_bind(&node.parent_id)
                .push_bind(node.order_key)
                .push_bind(node.owner_domain.as_str())
                .push_bind(*node_revision)
                .push_bind(&node.body_sexpr)
                .push_bind(&node.content_hash)
                .push_bind(&node.subtree_hash);
        });
        let inserted = query.build().execute(&mut **transaction).await?;
        if usize::try_from(inserted.rows_affected()).ok() != Some(chunk.len()) {
            return Err(ContextDbError::Precondition(
                "Runtime Context bulk Node insert was incomplete".to_string(),
            ));
        }
    }
    Ok(())
}

async fn update_nodes(
    transaction: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    nodes: &[ContextNodeRecord],
) -> ContextDbResult<()> {
    if nodes.is_empty() {
        return Ok(());
    }
    let encoded = nodes
        .iter()
        .map(|node| {
            Ok((
                node,
                i64::try_from(node.node_revision).map_err(|_| {
                    ContextDbError::Invalid("Node revision exceeds PostgreSQL BIGINT".to_string())
                })?,
            ))
        })
        .collect::<ContextDbResult<Vec<_>>>()?;
    for chunk in encoded.chunks(MAX_BULK_NODES) {
        let mut query = QueryBuilder::<Postgres>::new(
            r#"UPDATE contextdb_nodes AS target
               SET parent_id = patch.parent_id,
                   order_key = patch.order_key,
                   owner_domain = patch.owner_domain,
                   node_revision = patch.node_revision,
                   body_sexpr = patch.body_sexpr,
                   content_hash = patch.content_hash,
                   subtree_hash = patch.subtree_hash
               FROM ("#,
        );
        query.push_values(chunk, |mut row, (node, node_revision)| {
            row.push_bind(&node.node_id)
                .push_bind(&node.parent_id)
                .push_bind(node.order_key)
                .push_bind(node.owner_domain.as_str())
                .push_bind(*node_revision)
                .push_bind(&node.body_sexpr)
                .push_bind(&node.content_hash)
                .push_bind(&node.subtree_hash);
        });
        query.push(
            r#") AS patch(node_id, parent_id, order_key, owner_domain,
                          node_revision, body_sexpr, content_hash, subtree_hash)
               WHERE target.context_id = "#,
        );
        query
            .push_bind(context_id)
            .push(" AND target.node_id = patch.node_id");
        let updated = query.build().execute(&mut **transaction).await?;
        if usize::try_from(updated.rows_affected()).ok() != Some(chunk.len()) {
            return Err(ContextDbError::Precondition(
                "Runtime Context bulk Node update was incomplete".to_string(),
            ));
        }
    }
    Ok(())
}

fn node_from_row(row: &PgRow) -> ContextDbResult<ContextNodeRecord> {
    Ok(ContextNodeRecord {
        node_id: row.get("node_id"),
        parent_id: row.get("parent_id"),
        order_key: row.get("order_key"),
        owner_domain: AuthorityDomain::from_storage(&row.get::<String, _>("owner_domain"))?,
        node_revision: positive_u64(row, "node_revision", "Node revision")?,
        body_sexpr: row.get("body_sexpr"),
        content_hash: row.get("content_hash"),
        subtree_hash: row.get("subtree_hash"),
    })
}

fn validate_schema_version(row: &PgRow, context_id: &str) -> ContextDbResult<()> {
    let version = row.get::<i32, _>("schema_version");
    if version != SCHEMA_VERSION {
        return Err(ContextDbError::Corrupt(format!(
            "Runtime Context '{context_id}' uses unsupported ContextDB schema version {version}"
        )));
    }
    Ok(())
}

fn positive_u64(row: &PgRow, column: &str, label: &str) -> ContextDbResult<u64> {
    u64::try_from(row.get::<i64, _>(column))
        .map_err(|_| ContextDbError::Corrupt(format!("invalid {label}")))
}

fn parse_pg_runtime_head_row(row: &PgRow) -> ContextDbResult<ContextStateHead> {
    Ok(ContextStateHead {
        context_id: row.get("context_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))
            .map_err(|_| ContextDbError::Corrupt("invalid Runtime Context revision".to_string()))?,
        state_hash: row.get("state_hash"),
        head_event_id: row.get("head_event_id"),
        updated_at: DateTime::parse_from_rfc3339(&row.get::<String, _>("updated_at"))
            .map_err(|error| ContextDbError::Corrupt(error.to_string()))?
            .with_timezone(&Utc),
    })
}
