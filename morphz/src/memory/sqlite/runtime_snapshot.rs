use super::*;
use crate::orchestrator::context::cognitive_version::{sqlite as branch, writable};

pub(super) fn sqlite_snapshot_component<T>(
    row: &SqliteRow,
    column: &str,
) -> Result<T, Box<dyn std::error::Error + Send + Sync>>
where
    T: serde::de::DeserializeOwned,
{
    Ok(serde_json::from_str(&row.get::<String, _>(column))?)
}

impl SqliteStore {
    pub(super) fn runtime_directory_sql() -> &'static str {
        // The bundled SQLite replans on LIMIT and indexed equality binds, even
        // on warm SQLx connections. Unary + is a no-op on these parameters;
        // keep it off columns so the ordinary directory indexes stay usable.
        // A freshly opened database may still have statistics from a single
        // Context. Hint point lookups so unrelated delegates don't turn them
        // into full scans while those statistics are stale.
        // Every scalar subquery belongs to this one SQLite statement snapshot.
        // `json(...)` marks nested JSON values so arrays contain objects rather
        // than escaped JSON strings.
        // The active Session and metadata candidates do not use exclusion_reason.
        // Read them from the same authorized scope directly, avoiding repeated
        // expansion of unused classification CTEs under SQLite's cursor limit.
        let directory_sql_prefix = r#"WITH
               scoped_sessions AS NOT MATERIALIZED (
                 SELECT s.*,
                        sm.attention_state AS mount_attention_state,
                        sm.attention_revision AS mount_attention_revision,
                        sm.attention_reason AS mount_attention_reason,
                        sm.attention_changed_at AS mount_attention_changed_at,
                        sm.attention_event_id AS mount_attention_event_id
                 FROM sessions s
                 JOIN session_mounts sm
                   ON sm.session_id = s.id AND sm.unmounted_at IS NULL
                 WHERE unlikely(s.context_id = +?1)
                   AND (
                     ?6 IS NULL
                     OR EXISTS (
                       SELECT 1
                       FROM session_principal_bindings visible_binding
                       WHERE visible_binding.session_id = s.id
                         AND visible_binding.unbound_at IS NULL
                         AND visible_binding.principal_id IN (
                           SELECT CAST(value AS TEXT) FROM json_each(?6)
                         )
                     )
                   )
               ),
               active_policy AS (
                 SELECT COALESCE(MAX(
                   CASE WHEN id = +?2 AND context_sharing = 'isolated' THEN 1 ELSE 0 END
                 ), 0) AS current_is_isolated
                 FROM scoped_sessions WHERE id = +?2
               ),
               classified_sessions AS NOT MATERIALIZED (
                 SELECT s.id,s.status,s.context_sharing,s.last_activity_at,s.directory_priority,
                   CASE
                     WHEN s.id = +?2 THEN NULL
                     WHEN policy.current_is_isolated != 0 OR s.context_sharing = 'isolated'
                       THEN 'isolated'
                     WHEN s.status = 'archived' THEN 'archived'
                     WHEN s.mount_attention_state = 'retired' THEN 'retired'
                     WHEN s.last_activity_at < ?3 THEN 'outside_window'
                     ELSE NULL
                   END AS exclusion_reason
                 FROM scoped_sessions s
                 CROSS JOIN active_policy policy
               ),
               full_other_ids AS MATERIALIZED (
                 SELECT id,last_activity_at FROM classified_sessions
                 WHERE exclusion_reason IS NULL AND id <> ?2
                 ORDER BY last_activity_at DESC,id LIMIT +?4
               ),
               full_session_ids AS MATERIALIZED (
                 SELECT id FROM (
                   SELECT id,last_activity_at,0 AS selection_order FROM scoped_sessions WHERE id=+?2
                   UNION ALL
                   SELECT id,last_activity_at,1 AS selection_order FROM full_other_ids
                 ) full_page ORDER BY selection_order,last_activity_at DESC,id LIMIT +?4
               ),
               metadata_candidate_ids AS NOT MATERIALIZED (
                 SELECT s.id, s.last_activity_at,s.directory_priority
                 FROM scoped_sessions s
                 CROSS JOIN active_policy policy
                 WHERE s.directory_priority < 4 AND NOT EXISTS (
                         SELECT 1 FROM full_session_ids selected_full
                         WHERE selected_full.id = s.id
                       )
                   AND NOT (
                     s.id <> ?2
                     AND (policy.current_is_isolated != 0 OR s.context_sharing = 'isolated')
                   )
                   AND (
                     EXISTS (
                       SELECT 1 FROM thread_activations activation
                       WHERE activation.session_id = s.id
                         AND activation.status IN ('queued', 'running')
                     )
                     OR EXISTS (
                       SELECT 1 FROM objectives objective
                       WHERE objective.context_id = +?1
                         AND objective.coordinator_session_id = s.id
                         AND objective.status IN ('active', 'paused', 'blocked')
                     )
                   )
               ),
               metadata_session_ids AS MATERIALIZED (
                 SELECT id FROM (
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=0 ORDER BY last_activity_at DESC,id LIMIT +?5) metadata_rank_0
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=1 ORDER BY last_activity_at DESC,id LIMIT +?5) metadata_rank_1
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=2 ORDER BY last_activity_at DESC,id LIMIT +?5) metadata_rank_2
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=3 ORDER BY last_activity_at DESC,id LIMIT +?5) metadata_rank_3
                 ) metadata_heads ORDER BY last_activity_at DESC,id LIMIT +?5
               ),
               selected_session_ids AS MATERIALIZED (
                 SELECT id, 0 AS projection_order FROM full_session_ids
                 UNION ALL
                 SELECT id, 1 AS projection_order FROM metadata_session_ids
               ),
               session_selection_counts AS (
                 SELECT
                   SUM(CASE WHEN exclusion_reason = 'archived' THEN 1 ELSE 0 END) AS archived,
                   SUM(CASE WHEN exclusion_reason = 'retired' THEN 1 ELSE 0 END) AS retired,
                   SUM(CASE WHEN exclusion_reason = 'isolated' THEN 1 ELSE 0 END) AS isolated,
                   SUM(CASE WHEN exclusion_reason = 'outside_window' THEN 1 ELSE 0 END)
                     AS outside_window,
                   MAX(
                     SUM(CASE WHEN exclusion_reason IS NULL THEN 1 ELSE 0 END) - ?4,
                     0
                   ) AS over_count,
                   MAX((SELECT COUNT(*) FROM metadata_candidate_ids) - ?5, 0)
                     AS metadata_over_count
                 FROM classified_sessions
               ),
               session_rows AS (
                 SELECT json_object(
                   'id', s.id, 'agent_id', s.agent_id, 'context_id', s.context_id,
                   'parent_session_id', s.parent_session_id, 'title', s.title,
                   'status', s.status, 'model_alias', s.model_alias,
                   'reasoning_effort', s.reasoning_effort, 'permission_mode', s.permission_mode,
                   'sandbox_mode', s.sandbox_mode,
                   'default_target_id', s.default_target_id,
                   'context_sharing', s.context_sharing, 'created_at', s.created_at,
                   'updated_at', s.updated_at, 'last_activity_at', s.last_activity_at,
                   'attention_state', s.mount_attention_state,
                   'attention_revision', s.mount_attention_revision,
                   'attention_reason', s.mount_attention_reason,
                   'attention_changed_at', s.mount_attention_changed_at,
                   'attention_event_id', s.mount_attention_event_id
                 ) AS value
                 FROM selected_session_ids selected
                 JOIN scoped_sessions s ON s.id = selected.id
                 ORDER BY selected.projection_order, s.last_activity_at DESC, s.id
               ),
               objective_rows AS (
                 SELECT json_object(
                   'model_alias', model_alias, 'reasoning_effort', reasoning_effort,
                   'id', id, 'agent_id', agent_id, 'context_id', context_id,
                   'coordinator_session_id', coordinator_session_id,
                   'delivery_session_id', delivery_session_id,
                   'parent_objective_id', parent_objective_id,
                   'source_event_id', source_event_id,
                   'initiating_principal_id', initiating_principal_id,
                   'stated_objective', stated_objective, 'revision', revision,
                   'generation', generation, 'status', status,
                   'status_reason', status_reason,
                   'wait_condition', CASE WHEN wait_condition_json IS NULL
                     THEN NULL ELSE json(wait_condition_json) END,
                   'completion_intent', CASE WHEN completion_intent_json IS NULL
                     THEN NULL ELSE json(completion_intent_json) END,
                   'active_evaluation_id', active_evaluation_id,
                   'evaluation_lease_expires_at', evaluation_lease_expires_at,
                   'continuation_sequence', continuation_sequence,
                   'token_budget', token_budget, 'tokens_used', tokens_used,
                   'time_used_seconds', time_used_seconds,
                   'created_at', created_at, 'updated_at', updated_at
                 ) AS value
                 FROM objectives objective
                 WHERE objective.context_id = +?1
                   AND objective.status IN ('active', 'paused', 'blocked')
                   AND objective.coordinator_session_id IN (SELECT id FROM selected_session_ids)
                 ORDER BY objective.updated_at DESC, objective.id
               ),
               assignment_rows AS (
                 SELECT json_object(
                   'id', id, 'kind', kind, 'external_id', external_id,
                   'agent_id', agent_id, 'context_id', context_id,
                   'session_id', session_id, 'role', role, 'request_id', request_id,
                   'objective_id', objective_id, 'counterparty_id', counterparty_id,
                   'summary', summary, 'input', json(input_json),
                   'output', CASE WHEN output_json IS NULL THEN NULL ELSE json(output_json) END,
                   'status', status, 'status_reason', status_reason,
                   'lease_expires_at', lease_expires_at, 'revision', revision,
                   'created_at', created_at, 'updated_at', updated_at
                 ) AS value
                 FROM work_assignments assignment
                 WHERE assignment.context_id = +?1
                   AND assignment.status IN ('queued', 'running')
                   AND assignment.session_id IN (SELECT id FROM full_session_ids)
                 ORDER BY assignment.updated_at DESC, assignment.id
                 LIMIT 32
               ),
               capability_rows AS (
                 SELECT json_object(
                   'context_id', context_id, 'capability_id', capability_id,
                   'enabled', json(CASE WHEN enabled != 0 THEN 'true' ELSE 'false' END),
                   'revision', revision, 'updated_at', updated_at
                 ) AS value
                 FROM context_capability_bindings
                 WHERE context_id = +?1
                 ORDER BY capability_id
               ),
               activation_rows AS (
                 SELECT json_object(
                   'id', id, 'revision', revision, 'generation', generation,
                   'agent_id', agent_id, 'context_id', context_id,
                   'session_id', session_id,
                   'initiating_principal_id', initiating_principal_id,
                   'trigger_event_id', trigger_event_id,
                   'trigger_sequence', trigger_sequence, 'trigger_kind', trigger_kind,
                   'parent_activation_id', parent_activation_id,
                   'root_turn_id', root_turn_id,
                   'context_snapshot_version', context_snapshot_version,
                   'model_alias', model_alias, 'reasoning_effort', reasoning_effort,
                   'status', status, 'claimed_by', claimed_by,
                   'lease_expires_at', lease_expires_at,
                   'dialogue_lane_released_at', dialogue_lane_released_at,
                   'created_at', created_at, 'updated_at', updated_at
                 ) AS value
                 FROM thread_activations activation
                 WHERE activation.context_id = +?1
                   AND activation.status IN ('queued', 'running')
                   AND activation.session_id IN (SELECT id FROM selected_session_ids)
                 ORDER BY activation.created_at, activation.id
               ),
               principal_binding_rows AS (
                 SELECT json_object(
                   'session_id', b.session_id, 'principal_id', b.principal_id,
                   'bound_at', b.bound_at, 'unbound_at', b.unbound_at
                 ) AS value
                 FROM selected_session_ids selected
                 CROSS JOIN session_principal_bindings b ON unlikely(b.session_id = selected.id)
                 WHERE b.unbound_at IS NULL
                 ORDER BY b.session_id, b.principal_id
               )
               SELECT
                 json_object(
                   'id', c.id, 'agent_id', c.agent_id, 'title', c.title,
                   'status', c.status, 'created_at', c.created_at,
                   'updated_at', c.updated_at, 'seed_context_id', c.seed_context_id,
                   'seed_context_version', c.seed_context_version,
                   'seed_snapshot_hash', c.seed_snapshot_hash,
                   'seed_projection', c.seed_projection,
                   'requested_hard_token_limit', c.requested_hard_token_limit,
                   'token_budget_revision', c.token_budget_revision
                 ) AS context_json,
                 COALESCE(
                   (SELECT json_object(
                      'context_id', clock.context_id, 'tick', clock.tick,
                      'last_signal_batch_id', clock.last_signal_batch_id,
                      'revision', clock.revision
                    ) FROM context_cognitive_clocks clock
                    WHERE clock.context_id = c.id),
                   json_object(
                     'context_id', c.id, 'tick', 0,
                     'last_signal_batch_id', NULL, 'revision', 0
                   )
                 ) AS cognitive_clock_json,
"#;
        let context_db_mind_columns = r#"
                 COALESCE(
                   (SELECT CASE WHEN runtime_head.revision = ?7
                    THEN 'null'
                    ELSE json_object(
                      'context_id', context_db.context_id,
                      'revision', context_db.revision,
                      'root_node_id', context_db.root_node_id,
                      'root_hash', context_db.root_hash,
                      'nodes', json(COALESCE(
                        (SELECT json_group_array(json(node_value))
                         FROM (
                           SELECT json_object(
                             'node_id', node.node_id,
                             'parent_id', node.parent_id,
                             'order_key', node.order_key,
                             'owner_domain', node.owner_domain,
                             'node_revision', node.node_revision,
                             'body_sexpr', node.body_sexpr,
                             'content_hash', node.content_hash,
                             'subtree_hash', node.subtree_hash
                           ) AS node_value
                           FROM contextdb_nodes node
                           WHERE node.context_id = context_db.context_id
                           ORDER BY node.parent_id, node.order_key, node.node_id
                         )),
                        '[]'
                      ))
                    ) END
                    FROM contextdb_contexts context_db
                    JOIN contextdb_runtime_heads runtime_head
                      ON unlikely(runtime_head.context_id = context_db.context_id)
                    WHERE unlikely(context_db.context_id = c.id)
                      AND context_db.schema_version = 1),
                   'null'
                 ) AS context_db_mind_json,
                 (SELECT context_id FROM contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_context_id,
                 (SELECT revision FROM contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_revision,
                 (SELECT updated_at FROM contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_updated_at,
                 (SELECT state_hash FROM contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_hash,
                 (SELECT head_event_id FROM contextdb_runtime_heads
                   WHERE context_id = c.id)
                   AS mind_head_event_id,
"#;
        let directory_sql_suffix = r#"
                 COALESCE((SELECT json_group_array(json(value)) FROM session_rows), '[]')
                   AS sessions_json,
                 (SELECT json_object(
                    'archived', COALESCE(archived, 0),
                    'retired', COALESCE(retired, 0),
                    'isolated', COALESCE(isolated, 0),
                    'outside_window', COALESCE(outside_window, 0),
                    'over_count', COALESCE(over_count, 0),
                    'metadata_over_count', COALESCE(metadata_over_count, 0)
                  ) FROM session_selection_counts) AS session_exclusions_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM objective_rows), '[]')
                   AS objectives_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM assignment_rows), '[]')
                   AS work_assignments_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM capability_rows), '[]')
                   AS capability_bindings_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM activation_rows), '[]')
                   AS active_activations_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM principal_binding_rows), '[]')
                   AS principal_bindings_json
               FROM cognitive_contexts c
               WHERE c.id = +?1"#;
        static CONTEXT_DB_DIRECTORY_SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        CONTEXT_DB_DIRECTORY_SQL.get_or_init(|| {
            [
                directory_sql_prefix,
                context_db_mind_columns,
                directory_sql_suffix,
            ]
            .concat()
        })
    }
}

#[async_trait::async_trait]
impl ContextRuntimeSnapshotStore for SqliteStore {
    fn storage_backend_name(&self) -> &'static str {
        "sqlite"
    }

    async fn read_context_runtime_directory_snapshot(
        &self,
        request: &ContextRuntimeDirectoryRequest,
    ) -> Result<Option<ContextRuntimeDirectorySnapshot>, Box<dyn std::error::Error + Send + Sync>>
    {
        let request = request.clone().normalized();
        let context_id = request.context_id.as_str();
        let active_session_id = request.active_session_id.as_str();
        let active_after = request.active_after.to_rfc3339();
        let max_full_sessions = i64::try_from(request.max_full_sessions)?;
        let max_metadata_sessions = i64::try_from(request.max_metadata_sessions)?;
        let known_context_state_revision = request
            .known_context_state_revision
            .map(i64::try_from)
            .transpose()?;
        let principal_ids = request
            .session_filter
            .principal_ids
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        // Keep the bounded Runtime directory and the authoritative ContextDB
        // Mind on one SQLite read snapshot.
        let mut transaction = self.pool.begin().await?;
        let row = sqlx::query(Self::runtime_directory_sql())
            .bind(context_id)
            .bind(active_session_id)
            .bind(active_after)
            .bind(max_full_sessions)
            .bind(max_metadata_sessions)
            .bind(principal_ids)
            .bind(known_context_state_revision)
            .fetch_optional(&mut *transaction)
            .await?;

        let Some(row) = row else {
            transaction.commit().await?;
            return Ok(None);
        };
        let head_revision = row.get::<Option<i64>, _>("mind_head_revision");
        let context_state_head = match head_revision {
            Some(revision) => Some(ContextStateHead {
                context_id: row
                    .get::<Option<String>, _>("mind_head_context_id")
                    .ok_or("Context state head 缺少 context_id")?,
                revision: u64::try_from(revision)?,
                state_hash: row
                    .get::<Option<String>, _>("mind_head_hash")
                    .ok_or("Context state head 缺少 state_hash")?,
                head_event_id: row.get("mind_head_event_id"),
                updated_at: parse_time(
                    &row.get::<Option<String>, _>("mind_head_updated_at")
                        .ok_or("Context state head 缺少 updated_at")?,
                ),
            }),
            None => None,
        };
        let context_state = if writable::is_branch(context_id) {
            if let Some(head) = context_state_head
                .as_ref()
                .filter(|head| Some(head.revision) != request.known_context_state_revision)
            {
                branch::decode_branch(
                    &mut transaction,
                    context_id,
                    serde_json::from_str(&row.get::<String, _>("context_db_mind_json"))?,
                    head,
                )
                .await?
            } else {
                None
            }
        } else {
            self.context_db
                .decode_context_state_snapshot_json(&row.get::<String, _>("context_db_mind_json"))?
        };
        crate::context_store::ensure_context_head_matches_state(
            context_state_head.as_ref(),
            context_state.as_ref(),
        )?;
        if context_state.is_none()
            && context_state_head
                .as_ref()
                .is_some_and(|head| Some(head.revision) != request.known_context_state_revision)
        {
            return Err(
                "ContextStore directory snapshot omitted a non-matching state payload".into(),
            );
        }
        let snapshot = ContextRuntimeDirectorySnapshot::from_components(
            sqlite_snapshot_component(&row, "context_json")?,
            sqlite_snapshot_component(&row, "cognitive_clock_json")?,
            context_state_head,
            context_state,
            sqlite_snapshot_component::<ContextRuntimeSessionExclusions>(
                &row,
                "session_exclusions_json",
            )?,
            sqlite_snapshot_component(&row, "sessions_json")?,
            sqlite_snapshot_component(&row, "objectives_json")?,
            sqlite_snapshot_component(&row, "work_assignments_json")?,
            sqlite_snapshot_component(&row, "capability_bindings_json")?,
            sqlite_snapshot_component(&row, "active_activations_json")?,
            sqlite_snapshot_component(&row, "principal_bindings_json")?,
        )?;
        transaction.commit().await?;
        Ok(Some(snapshot))
    }

    async fn read_context_runtime_scheduler_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        delivery_thread_ids: &[String],
        recent_terminal_limit: usize,
        group_limit: usize,
    ) -> Result<ContextRuntimeSchedulerSnapshot, Box<dyn std::error::Error + Send + Sync>> {
        let delivery_thread_ids = serde_json::to_string(delivery_thread_ids)?;
        let recent_terminal_limit = i64::try_from(recent_terminal_limit)?;
        let group_limit = i64::try_from(group_limit)?;
        let row = sqlx::query(
            r#"WITH
               visible_sessions(id) AS MATERIALIZED (
                 SELECT DISTINCT CAST(value AS TEXT) FROM json_each(?)
               ),
               delivery_ids(id) AS (
                 SELECT CAST(value AS TEXT) FROM json_each(?)
               ),
               active_ids AS (
                 SELECT id, 0 AS projection_bucket, created_at AS order_time,
                        id AS order_id
                 FROM threads
                 WHERE context_id = ? AND status = 'open'
                   AND session_id IN (SELECT id FROM visible_sessions)
               ),
               delivery_projection_ids AS (
                 SELECT thread.id, 1 AS projection_bucket, '' AS order_time,
                        thread.id AS order_id
                 FROM threads thread
                 JOIN delivery_ids requested ON requested.id = thread.id
                 WHERE thread.context_id = ?
                   AND thread.session_id IN (SELECT id FROM visible_sessions)
                   AND thread.delivery_status IN ('pending', 'deferred')
                   AND NOT EXISTS (
                     SELECT 1 FROM active_ids active WHERE active.id = thread.id
                   )
               ),
               recent_candidates AS (
                 SELECT t.id, t.updated_at
                 FROM visible_sessions s
                 CROSS JOIN threads t
                 WHERE t.id IN (
                   SELECT id FROM threads
                   WHERE context_id = ? AND session_id = s.id
                     AND status IN ('completed', 'failed', 'cancelled')
                   ORDER BY updated_at DESC, id LIMIT ?
                 )
                 ORDER BY t.updated_at DESC, t.id LIMIT ?
               ),
               recent_projection_ids AS (
                 SELECT thread.id, 2 AS projection_bucket,
                        thread.updated_at AS order_time, thread.id AS order_id
                 FROM recent_candidates recent
                 JOIN threads thread ON thread.id = recent.id
                 WHERE thread.delivery_status NOT IN ('pending', 'deferred')
                   AND NOT EXISTS (
                     SELECT 1 FROM active_ids active WHERE active.id = thread.id
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM delivery_projection_ids delivery
                     WHERE delivery.id = thread.id
                   )
               ),
               projected_ids AS (
                 SELECT * FROM active_ids
                 UNION ALL SELECT * FROM delivery_projection_ids
                 UNION ALL SELECT * FROM recent_projection_ids
               ),
               projected_group_ids(id) AS (
                 SELECT DISTINCT thread.thread_group_id
                 FROM projected_ids projected
                 JOIN threads thread ON thread.id = projected.id
                 JOIN thread_groups g ON g.id = thread.thread_group_id
                   AND g.context_id = thread.context_id AND g.session_id = thread.session_id
                 WHERE thread.thread_group_id IS NOT NULL
                 ORDER BY thread.thread_group_id
                 LIMIT ?
               ),
               thread_rows AS (
                 SELECT projected.projection_bucket, projected.order_time,
                        projected.order_id,
                   json_object(
                     'model_alias', thread.model_alias, 'reasoning_effort', thread.reasoning_effort,
                     'id', thread.id, 'revision', thread.revision,
                     'response_annotations', thread.response_annotations,
                     'generation', thread.generation, 'agent_id', thread.agent_id,
                     'context_id', thread.context_id, 'session_id', thread.session_id,
                     'initiating_principal_id', thread.initiating_principal_id,
                     'root_turn_id', thread.root_turn_id, 'kind', thread.kind,
                     'lifecycle', thread.status, 'control_state', thread.control_state,
                     'executor_kind', thread.executor_kind,
                     'executor_id', thread.executor_id, 'target_id', thread.target_id,
                     'supervision', json_object(
                       'lifetime', thread.lifetime,
                       'supervisor_kind', thread.supervisor_kind,
                       'supervisor_id', thread.supervisor_id,
                       'generation', thread.supervision_generation,
                       'origin_evaluation_id', thread.origin_evaluation_id,
                       'parent_thread_id', thread.parent_thread_id,
                       'thread_group_id', thread.thread_group_id,
                       'completion_contract', json(thread.completion_contract_json)
                     ),
                     'result_text', thread.result_text,
                     'result_event_id', thread.result_event_id,
                     'delivery_status', thread.delivery_status,
                     'delivery_event_id', thread.delivery_event_id,
                     'created_at', thread.created_at, 'updated_at', thread.updated_at
                   ) AS value
                 FROM projected_ids projected
                 JOIN threads thread ON thread.id = projected.id
               ),
               group_rows AS (
                 SELECT group_record.created_at, group_record.id,
                   json_object(
                     'id', group_record.id, 'revision', group_record.revision,
                     'context_id', group_record.context_id,
                     'session_id', group_record.session_id,
                     'supervisor_kind', group_record.supervisor_kind,
                     'supervisor_id', group_record.supervisor_id,
                     'generation', group_record.generation,
                     'policy', group_record.policy,
                     'required_count', group_record.required_count,
                     'terminal_count', group_record.terminal_count,
                     'successful_count', group_record.successful_count,
                     'status', group_record.status,
                     'completion_contract', json(group_record.completion_contract_json),
                     'terminal_summary', json(group_record.terminal_summary_json),
                     'barrier_event_id', group_record.barrier_event_id,
                     'created_at', group_record.created_at,
                     'updated_at', group_record.updated_at,
                     'satisfied_at', group_record.satisfied_at
                   ) AS value
                 FROM projected_group_ids selected
                 JOIN thread_groups group_record ON group_record.id = selected.id
                 WHERE group_record.context_id = ?
               ),
               member_rows AS (
                 SELECT member.group_id, member.ordinal, member.thread_id,
                   json_object(
                     'group_id', member.group_id, 'thread_id', member.thread_id,
                     'ordinal', member.ordinal,
                     'required', json(CASE WHEN member.required != 0
                       THEN 'true' ELSE 'false' END),
                     'status', member.status, 'outcome_id', member.outcome_id,
                     'created_at', member.created_at, 'updated_at', member.updated_at
                   ) AS value
                 FROM projected_group_ids selected
                 JOIN thread_group_members member ON member.group_id = selected.id
                 JOIN threads child ON child.id = member.thread_id
                   AND child.session_id IN (SELECT id FROM visible_sessions)
               ),
               outcome_rows AS (
                 SELECT member.group_id, member.ordinal, outcome.created_at,
                   json_object(
                     'id', outcome.outcome_id, 'thread_id', outcome.thread_id,
                     'thread_generation', outcome.thread_generation,
                     'root_turn_id', outcome.root_turn_id,
                     'activation_id', outcome.activation_id,
                     'session_id', outcome.session_id,
                     'terminal_kind', outcome.terminal_kind,
                     'disposition', outcome.disposition, 'summary', outcome.summary,
                     'result_event_id', outcome.event_id,
                     'artifact_refs', json(outcome.artifact_refs_json),
                     'evidence_refs', json(outcome.evidence_refs_json),
                     'check_results', json(outcome.check_results_json),
                     'unresolved_failures', json(outcome.unresolved_failures_json),
                     'terminal_event_sequence', outcome.terminal_event_sequence,
                     'created_at', outcome.created_at,
                     'delivered_at', outcome.delivered_at
                   ) AS value
                 FROM projected_group_ids selected
                 JOIN thread_group_members member ON member.group_id = selected.id
                 JOIN threads child ON child.id = member.thread_id
                   AND child.session_id IN (SELECT id FROM visible_sessions)
                 JOIN thread_outcomes outcome ON outcome.thread_id = member.thread_id
                   AND outcome.session_id = child.session_id
               ),
               schedule_rows AS (
                 SELECT COALESCE(schedule.not_before, schedule.created_at) AS due_at,
                        schedule.id,
                   json_object(
                     'id', schedule.id, 'revision', schedule.revision,
                     'thread_id', schedule.thread_id,
                     'source_turn_id', schedule.source_turn_id,
                     'intent', schedule.intent, 'model_alias', schedule.model_alias,
                     'reasoning_effort', schedule.reasoning_effort,
                     'status', schedule.status, 'not_before', schedule.not_before,
                     'interval_seconds', schedule.interval_seconds,
                     'dependency_thread_ids', json(schedule.dependency_thread_ids_json),
                     'created_at', schedule.created_at, 'updated_at', schedule.updated_at
                   ) AS value
                 FROM active_ids active
                 JOIN schedules schedule ON schedule.thread_id = active.id
                 WHERE schedule.status = 'queued'
               ),
               signal_rows AS (
                 SELECT signal.sequence, signal.id,
                   json_object(
                     'id', signal.id, 'thread_id', signal.thread_id,
                     'thread_generation', signal.thread_generation,
                     'event_id', signal.event_id, 'principal_id', signal.principal_id,
                     'sequence', signal.sequence, 'kind', signal.kind,
                     'parent_activation_id', signal.parent_activation_id,
                     'status', signal.status, 'created_at', signal.created_at,
                     'claimed_at', signal.claimed_at,
                     'acknowledged_at', signal.acknowledged_at
                   ) AS value
                 FROM projected_ids projected
                 JOIN thread_signals signal ON signal.thread_id = projected.id
                 WHERE signal.status = 'pending'
               )
               SELECT
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM thread_rows
                   ORDER BY projection_bucket, order_time,
                     CASE WHEN projection_bucket = 2 THEN order_id END DESC,
                     CASE WHEN projection_bucket != 2 THEN order_id END
                 )), '[]') AS threads_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM group_rows ORDER BY created_at, id
                 )), '[]') AS thread_groups_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM member_rows ORDER BY group_id, ordinal, thread_id
                 )), '[]') AS thread_group_members_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM outcome_rows ORDER BY group_id, ordinal, created_at
                 )), '[]') AS thread_outcomes_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM schedule_rows ORDER BY due_at, id
                 )), '[]') AS schedules_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM signal_rows ORDER BY sequence, id
                 )), '[]') AS thread_signals_json"#,
        )
        .bind(serde_json::to_string(session_ids)?)
        .bind(delivery_thread_ids)
        .bind(context_id)
        .bind(context_id)
        .bind(context_id)
        .bind(recent_terminal_limit)
        .bind(recent_terminal_limit)
        .bind(group_limit)
        .bind(context_id)
        .fetch_one(&self.pool)
        .await?;

        ContextRuntimeSchedulerSnapshot::from_components(
            sqlite_snapshot_component(&row, "threads_json")?,
            sqlite_snapshot_component(&row, "thread_groups_json")?,
            sqlite_snapshot_component(&row, "thread_group_members_json")?,
            sqlite_snapshot_component(&row, "thread_outcomes_json")?,
            sqlite_snapshot_component(&row, "schedules_json")?,
            sqlite_snapshot_component(&row, "thread_signals_json")?,
        )
    }

    async fn read_context_activation_causality_snapshot(
        &self,
        context_id: &str,
        activation_id: &str,
        root_turn_id: &str,
        trigger_event_id: &str,
        turn_selections_scope: Option<(&str, u64, u64)>,
    ) -> Result<ContextActivationCausalitySnapshot, Box<dyn std::error::Error + Send + Sync>> {
        let (selection_session, selection_generation, selection_through) =
            match turn_selections_scope {
                Some((session_id, generation, through)) => (
                    Some(session_id),
                    Some(i64::try_from(generation)?),
                    Some(i64::try_from(through)?),
                ),
                None => (None, None, None),
            };
        let row = sqlx::query(
            r#"WITH first_activation AS (
                 SELECT trigger_event_id, trigger_sequence
                 FROM thread_activations
                 WHERE context_id = ? AND root_turn_id = ?
                 ORDER BY created_at, id
                 LIMIT 1
               ),
               target_thread AS (
                 SELECT id FROM threads WHERE context_id = ? AND root_turn_id = ?
               ),
               turn_selection_counts AS (
                 SELECT COUNT(*) AS attempts,
                        COUNT(*) FILTER (WHERE EXISTS (
                          SELECT 1 FROM json_each(e.payload, '$.calls') c
                          WHERE json_extract(c.value, '$.name') = 'context_tx'
                        )) AS maintenance
                 FROM events e
                 JOIN target_thread tt ON e.thread_id = tt.id
                 WHERE ? IS NOT NULL
                   AND e.context_id = ?
                   AND e.type = 'runtime_control' AND e.topic = 'runtime/tool_calls_selected'
                   AND e.session_id = ? AND e.root_turn_id = ?
                   AND json_extract(e.payload, '$.thread_generation') = ?
                   AND e.rowid <= ?
               ),
               activation_signal_rows AS (
                 SELECT link.ordinal,
                   json_object(
                     'id', signal.id, 'thread_id', signal.thread_id,
                     'thread_generation', signal.thread_generation,
                     'event_id', signal.event_id, 'principal_id', signal.principal_id,
                     'sequence', signal.sequence, 'kind', signal.kind,
                     'parent_activation_id', signal.parent_activation_id,
                     'status', signal.status, 'created_at', signal.created_at,
                     'claimed_at', signal.claimed_at,
                     'acknowledged_at', signal.acknowledged_at
                   ) AS value
                 FROM activation_signals link
                 JOIN thread_signals signal ON signal.id = link.signal_id
                 WHERE link.activation_id = ?
               )
               SELECT
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM activation_signal_rows ORDER BY ordinal
                 )), '[]') AS activation_signals_json,
                 COALESCE((SELECT json_object(
                   'id', thread.id, 'revision', thread.revision,
                   'response_annotations', thread.response_annotations,
                   'model_alias', thread.model_alias, 'reasoning_effort', thread.reasoning_effort,
                   'generation', thread.generation, 'agent_id', thread.agent_id,
                   'context_id', thread.context_id, 'session_id', thread.session_id,
                   'initiating_principal_id', thread.initiating_principal_id,
                   'root_turn_id', thread.root_turn_id, 'kind', thread.kind,
                   'lifecycle', thread.status, 'control_state', thread.control_state,
                   'executor_kind', thread.executor_kind,
                   'executor_id', thread.executor_id, 'target_id', thread.target_id,
                   'supervision', json_object(
                     'lifetime', thread.lifetime,
                     'supervisor_kind', thread.supervisor_kind,
                     'supervisor_id', thread.supervisor_id,
                     'generation', thread.supervision_generation,
                     'origin_evaluation_id', thread.origin_evaluation_id,
                     'parent_thread_id', thread.parent_thread_id,
                     'thread_group_id', thread.thread_group_id,
                     'completion_contract', json(thread.completion_contract_json)
                   ),
                   'result_text', thread.result_text,
                   'result_event_id', thread.result_event_id,
                   'delivery_status', thread.delivery_status,
                   'delivery_event_id', thread.delivery_event_id,
                   'created_at', thread.created_at, 'updated_at', thread.updated_at
                 ) FROM threads thread
                 WHERE thread.context_id = ? AND thread.root_turn_id = ?), 'null')
                   AS thread_json,
                 COALESCE((SELECT json_object(
                   'id', event.id, 'sequence', event.rowid,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', json(event.payload)
                 ) FROM events event
                 WHERE event.context_id = ? AND event.id = ?), 'null')
                   AS trigger_event_json,
                 COALESCE((SELECT json_object(
                   'id', event.id, 'sequence', event.rowid,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', json(event.payload)
                 ) FROM events event
                 WHERE event.context_id = ? AND event.id = ?), 'null')
                   AS direct_root_event_json,
                 COALESCE((SELECT json_object(
                   'id', event.id, 'sequence', event.rowid,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', json(event.payload)
                 ) FROM first_activation first
                 JOIN events event ON event.id = first.trigger_event_id
                 WHERE event.context_id = ?), 'null') AS first_trigger_event_json,
                 COALESCE(
                   (SELECT event.rowid FROM events event
                    WHERE event.context_id = ? AND event.id = ?),
                   (SELECT trigger_sequence FROM first_activation)
                 ) AS root_sequence,
                 (SELECT attempts FROM turn_selection_counts) AS turn_attempts,
                 (SELECT maintenance FROM turn_selection_counts) AS turn_maintenance"#,
        )
        .bind(context_id)
        .bind(root_turn_id)
        .bind(context_id)
        .bind(root_turn_id)
        .bind(selection_session)
        .bind(context_id)
        .bind(selection_session)
        .bind(root_turn_id)
        .bind(selection_generation)
        .bind(selection_through)
        .bind(activation_id)
        .bind(context_id)
        .bind(root_turn_id)
        .bind(context_id)
        .bind(trigger_event_id)
        .bind(context_id)
        .bind(root_turn_id)
        .bind(context_id)
        .bind(context_id)
        .bind(root_turn_id)
        .fetch_one(&self.pool)
        .await?;
        let thread = sqlite_snapshot_component::<Option<ThreadRecord>>(&row, "thread_json")?;
        let direct_root_event =
            sqlite_snapshot_component::<Option<Event>>(&row, "direct_root_event_json")?;
        let first_trigger_event =
            sqlite_snapshot_component::<Option<Event>>(&row, "first_trigger_event_json")?;
        let root_sequence = row
            .get::<Option<i64>, _>("root_sequence")
            .map(u64::try_from)
            .transpose()?;
        let turn_selections = if turn_selections_scope.is_some() && thread.is_some() {
            let attempts = row.get::<i64, _>("turn_attempts");
            let maintenance = row.get::<i64, _>("turn_maintenance");
            Some((usize::try_from(attempts)?, usize::try_from(maintenance)?))
        } else {
            None
        };
        Ok(ContextActivationCausalitySnapshot::from_components(
            sqlite_snapshot_component(&row, "activation_signals_json")?,
            thread,
            sqlite_snapshot_component(&row, "trigger_event_json")?,
            direct_root_event.or(first_trigger_event),
            root_sequence,
        )?
        .with_turn_selections(turn_selections))
    }

    async fn read_context_execution_resources_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        principal_id: Option<&str>,
        target_limit: usize,
        authorization_limit: usize,
    ) -> Result<ContextExecutionResourcesSnapshot, Box<dyn std::error::Error + Send + Sync>> {
        let target_limit = i64::try_from(target_limit)?;
        let authorization_limit = i64::try_from(authorization_limit)?;
        let row = sqlx::query(
            r#"WITH
               background_job_rows AS (
                 SELECT job.created_at, job.id,
                   json_object(
                     'id', job.id, 'revision', job.revision,
                     'activation_id', job.activation_id,
                     'thread_id', job.thread_id, 'agent_id', job.agent_id,
                     'context_id', job.context_id, 'session_id', job.session_id,
                     'initiating_principal_id', job.initiating_principal_id,
                     'target_id', job.target_id, 'tool_call_id', job.tool_call_id,
                     'tool_name', job.tool_name, 'request', json(job.request_json),
                     'status', job.status, 'retry_safety', job.retry_safety,
                     'claimed_by', job.claimed_by, 'claim_token', job.claim_token,
                     'lease_expires_at', job.lease_expires_at,
                     'heartbeat_at', job.heartbeat_at,
                     'approval_ref', job.approval_ref,
                     'side_effect_started_at', job.side_effect_started_at,
                     'cancel_requested_at', job.cancel_requested_at,
                     'cancel_reason', job.cancel_reason,
                     'progress_ref', job.progress_ref,
                     'checkpoint_generation', job.checkpoint_generation,
                     'checkpoint_due_at', job.checkpoint_due_at,
                     'result_event_id', job.result_event_id,
                     'result_refs', json(job.result_refs_json),
                     'error', job.error, 'exit_code', job.exit_code,
                     'created_at', job.created_at, 'started_at', job.started_at,
                     'updated_at', job.updated_at, 'finished_at', job.finished_at
                   ) AS value
                 FROM execution_jobs job
                 WHERE job.context_id = ? AND job.tool_name = 'exec/background'
                   AND job.session_id IN (SELECT value FROM json_each(?))
                   AND job.status IN ('queued', 'waiting_approval', 'running')
               ),
               target_rows AS (
                 SELECT target.updated_at, target.id,
                   json_object(
                     'id', target.id, 'revision', target.revision,
                     'owner_principal_id', target.owner_principal_id,
                     'provider_node_id', target.provider_node_id,
                     'kind', target.kind, 'name', target.name,
                     'status', target.status, 'platform', target.platform,
                     'workspace_root', target.workspace_root,
                     'capabilities', json(target.capabilities_json),
                     'metadata', json(target.metadata_json),
                     'policy_digest', target.policy_digest,
                     'created_at', target.created_at, 'updated_at', target.updated_at,
                     'last_seen_at', target.last_seen_at
                   ) AS value
                 FROM execution_targets target
                 WHERE ((? IS NULL AND target.owner_principal_id IS NULL)
                    OR (? IS NOT NULL AND (
                      target.owner_principal_id IS NULL OR target.owner_principal_id = ?
                    )))
                   AND target.id NOT LIKE 'browser-edge-%'
                 ORDER BY target.updated_at DESC, target.id
                 LIMIT ?
               ),
               authorization_rows AS (
                 SELECT authorization.updated_at, authorization.id,
                   json_object(
                     'id', authorization.id, 'revision', authorization.revision,
                     'target_id', authorization.target_id,
                     'owner_principal_id', authorization.owner_principal_id,
                     'scope', authorization.scope, 'scope_id', authorization.scope_id,
                     'status', authorization.status,
                     'created_at', authorization.created_at,
                     'updated_at', authorization.updated_at,
                     'revoked_at', authorization.revoked_at,
                     'revoke_reason', authorization.revoke_reason
                   ) AS value
                 FROM execution_target_authorizations authorization
                 WHERE ? IS NOT NULL AND authorization.owner_principal_id = ?
                 ORDER BY authorization.updated_at DESC, authorization.id
                 LIMIT ?
               )
               SELECT
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM background_job_rows ORDER BY created_at, id
                 )), '[]') AS background_jobs_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM target_rows ORDER BY updated_at DESC, id
                 )), '[]') AS execution_targets_json,
                 COALESCE((SELECT json_group_array(json(value)) FROM (
                   SELECT value FROM authorization_rows ORDER BY updated_at DESC, id
                 )), '[]') AS target_authorizations_json"#,
        )
        .bind(context_id)
        .bind(serde_json::to_string(session_ids)?)
        .bind(principal_id)
        .bind(principal_id)
        .bind(principal_id)
        .bind(target_limit)
        .bind(principal_id)
        .bind(principal_id)
        .bind(authorization_limit)
        .fetch_one(&self.pool)
        .await?;
        ContextExecutionResourcesSnapshot::from_components(
            sqlite_snapshot_component(&row, "background_jobs_json")?,
            sqlite_snapshot_component(&row, "execution_targets_json")?,
            sqlite_snapshot_component(&row, "target_authorizations_json")?,
        )
    }
}
