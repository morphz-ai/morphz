use super::*;
use crate::memory::ThreadRecord;
use crate::orchestrator::context::cognitive_version::{pg as branch, writable};

pub(in crate::memory::postgres) fn postgres_snapshot_component<T>(
    row: &PgRow,
    column: &str,
) -> Result<T, StoreError>
where
    T: serde::de::DeserializeOwned,
{
    Ok(serde_json::from_value(row.get::<JsonValue, _>(column))?)
}

#[async_trait::async_trait]
impl ContextRuntimeSnapshotStore for PostgresStore {
    fn storage_backend_name(&self) -> &'static str {
        "postgres"
    }

    async fn read_context_runtime_directory_snapshot(
        &self,
        request: &ContextRuntimeDirectoryRequest,
    ) -> Result<Option<ContextRuntimeDirectorySnapshot>, StoreError> {
        let request = request.clone().normalized();
        let context_id = request.context_id.as_str();
        let active_session_id = request.active_session_id.as_str();
        let active_after = request.active_after.to_rfc3339();
        let max_full_sessions = i64::try_from(request.max_full_sessions)?;
        let max_metadata_sessions = i64::try_from(request.max_metadata_sessions)?;
        let principal_ids = request.session_filter.principal_ids.clone();
        let known_context_state_revision = request
            .known_context_state_revision
            .map(i64::try_from)
            .transpose()?;
        // PostgreSQL gives one MVCC snapshot to the complete statement. Every
        // aggregate therefore describes one real directory state without a
        // client-driven BEGIN + seven sequential protocol round trips.
        let directory_sql_prefix = r#"WITH
               scoped_sessions AS NOT MATERIALIZED (
                 SELECT s.*
                 FROM sessions s
                 WHERE s.context_id = $1
                   AND (
                     $6::text[] IS NULL
                     OR EXISTS (
                       SELECT 1
                       FROM session_principal_bindings visible_binding
                       WHERE visible_binding.session_id = s.id
                         AND visible_binding.unbound_at IS NULL
                         AND visible_binding.principal_id = ANY($6::text[])
                     )
                   )
               ),
               active_policy AS (
                 SELECT COALESCE(
                   bool_or(context_sharing = 'isolated') FILTER (WHERE id = $2),
                   FALSE
                 ) AS current_is_isolated
                 FROM scoped_sessions WHERE id = $2
               ),
               classified_sessions AS NOT MATERIALIZED (
                 SELECT s.id,s.status,s.context_sharing,s.last_activity_at,s.directory_priority,
                   CASE
                     WHEN s.id = $2 THEN NULL
                     WHEN policy.current_is_isolated OR s.context_sharing = 'isolated'
                       THEN 'isolated'
                     WHEN s.status = 'archived' THEN 'archived'
                     WHEN s.attention_state = 'retired' THEN 'retired'
                     WHEN s.last_activity_at < $3 THEN 'outside_window'
                     ELSE NULL
                   END AS exclusion_reason
                 FROM scoped_sessions s
                 CROSS JOIN active_policy policy
               ),
               full_other_ids AS MATERIALIZED (
                 SELECT id,last_activity_at FROM classified_sessions
                 WHERE exclusion_reason IS NULL AND id <> $2
                 ORDER BY last_activity_at DESC,id LIMIT $4
               ),
               full_session_ids AS MATERIALIZED (
                 SELECT id FROM (
                   SELECT id,last_activity_at,0 AS selection_order FROM classified_sessions WHERE id=$2 AND exclusion_reason IS NULL
                   UNION ALL
                   SELECT id,last_activity_at,1 AS selection_order FROM full_other_ids
                 ) full_page ORDER BY selection_order,last_activity_at DESC,id LIMIT $4
               ),
               metadata_candidate_ids AS NOT MATERIALIZED (
                 SELECT s.id, s.last_activity_at,s.directory_priority
                 FROM classified_sessions s
                 CROSS JOIN active_policy policy
                 WHERE s.directory_priority < 4 AND NOT EXISTS (
                         SELECT 1 FROM full_session_ids selected_full
                         WHERE selected_full.id = s.id
                       )
                   AND NOT (
                     s.id <> $2
                     AND (policy.current_is_isolated OR s.context_sharing = 'isolated')
                   )
                   AND (
                     EXISTS (
                       SELECT 1 FROM thread_activations activation
                       WHERE activation.session_id = s.id
                         AND activation.status IN ('queued', 'running')
                     )
                     OR EXISTS (
                       SELECT 1 FROM objectives objective
                       WHERE objective.context_id = $1
                         AND objective.coordinator_session_id = s.id
                         AND objective.status IN ('active', 'paused', 'blocked')
                     )
                   )
               ),
               metadata_session_ids AS MATERIALIZED (
                 SELECT id FROM (
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=0 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_0
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=1 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_1
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=2 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_2
                 UNION ALL
                 SELECT * FROM (SELECT id,last_activity_at FROM metadata_candidate_ids WHERE directory_priority=3 ORDER BY last_activity_at DESC,id LIMIT $5) metadata_rank_3
                 ) metadata_heads ORDER BY last_activity_at DESC,id LIMIT $5
               ),
               selected_session_ids AS MATERIALIZED (
                 SELECT id, 0::smallint AS projection_order FROM full_session_ids
                 UNION ALL
                 SELECT id, 1::smallint AS projection_order FROM metadata_session_ids
               ),
               session_selection_counts AS (
                 SELECT
                   COUNT(*) FILTER (WHERE exclusion_reason = 'archived') AS archived,
                   COUNT(*) FILTER (WHERE exclusion_reason = 'retired') AS retired,
                   COUNT(*) FILTER (WHERE exclusion_reason = 'isolated') AS isolated,
                   COUNT(*) FILTER (WHERE exclusion_reason = 'outside_window') AS outside_window,
                   GREATEST(
                     COUNT(*) FILTER (WHERE exclusion_reason IS NULL) - $4,
                     0
                   ) AS over_count,
                   GREATEST(
                     (SELECT COUNT(*) FROM metadata_candidate_ids) - $5,
                     0
                   ) AS metadata_over_count
                 FROM classified_sessions
               )
               SELECT
                 to_jsonb(c) AS context_json,
                 COALESCE(
                   (SELECT to_jsonb(clock)
                    FROM context_cognitive_clocks clock
                    WHERE clock.context_id = c.id),
                   jsonb_build_object(
                     'context_id', c.id, 'tick', 0,
                     'last_signal_batch_id', NULL, 'revision', 0
                   )
                 ) AS cognitive_clock_json,
"#;
        let context_db_mind_columns = r#"
                 COALESCE(
                   (SELECT CASE WHEN runtime_head.revision = $7
                    THEN 'null'::jsonb
                    ELSE jsonb_build_object(
                      'context_id', context_db.context_id,
                      'revision', context_db.revision,
                      'root_node_id', context_db.root_node_id,
                      'root_hash', context_db.root_hash,
                      'nodes', COALESCE(
                        (SELECT jsonb_agg(
                           jsonb_build_object(
                             'node_id', node.node_id,
                             'parent_id', node.parent_id,
                             'order_key', node.order_key,
                             'owner_domain', node.owner_domain,
                             'node_revision', node.node_revision,
                             'body_sexpr', node.body_sexpr,
                             'content_hash', node.content_hash,
                             'subtree_hash', node.subtree_hash
                           ) ORDER BY node.parent_id, node.order_key, node.node_id
                         )
                         FROM contextdb_nodes node
                         WHERE node.context_id = context_db.context_id),
                        '[]'::jsonb
                      )
                    ) END
                    FROM contextdb_contexts context_db
                    JOIN contextdb_runtime_heads runtime_head
                      ON runtime_head.context_id = context_db.context_id
                    WHERE context_db.context_id = c.id
                      AND context_db.schema_version = 1),
                   'null'::jsonb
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
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(s)
                                     ORDER BY selected.projection_order,
                                              s.last_activity_at DESC, s.id)
                    FROM selected_session_ids selected
                    JOIN scoped_sessions s ON s.id = selected.id),
                   '[]'::jsonb
                 ) AS sessions_json,
                 (SELECT jsonb_build_object(
                    'archived', archived,
                    'retired', retired,
                    'isolated', isolated,
                    'outside_window', outside_window,
                    'over_count', over_count,
                    'metadata_over_count', metadata_over_count
                  ) FROM session_selection_counts) AS session_exclusions_json,
                 COALESCE(
                   (SELECT jsonb_agg(
                      (to_jsonb(o) - 'wait_condition_json' - 'completion_intent_json')
                      || jsonb_build_object(
                           'wait_condition', o.wait_condition_json,
                           'completion_intent', o.completion_intent_json
                         )
                      ORDER BY o.updated_at DESC, o.id
                    )
                    FROM objectives o
                    WHERE o.context_id = c.id
                      AND o.status IN ('active', 'paused', 'blocked')
                      AND o.coordinator_session_id IN (SELECT id FROM selected_session_ids)),
                   '[]'::jsonb
                 ) AS objectives_json,
                 COALESCE(
                   (SELECT jsonb_agg(item ORDER BY updated_at DESC, id)
                    FROM (
                      SELECT w.id, w.updated_at,
                        (to_jsonb(w) - 'input_json' - 'output_json')
                        || jsonb_build_object(
                             'input', w.input_json::jsonb,
                             'output', CASE WHEN w.output_json IS NULL
                               THEN NULL ELSE w.output_json::jsonb END
                           ) AS item
                      FROM work_assignments w
                      WHERE w.context_id = c.id
                        AND w.status IN ('queued', 'running')
                        AND w.session_id IN (SELECT id FROM full_session_ids)
                      ORDER BY w.updated_at DESC, w.id
                      LIMIT 32
                    ) bounded_assignments),
                   '[]'::jsonb
                 ) AS work_assignments_json,
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(binding) ORDER BY binding.capability_id)
                    FROM context_capability_bindings binding
                    WHERE binding.context_id = c.id),
                   '[]'::jsonb
                 ) AS capability_bindings_json,
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(activation)
                                     ORDER BY activation.created_at, activation.id)
                    FROM thread_activations activation
                    WHERE activation.context_id = c.id
                      AND activation.status IN ('queued', 'running')
                      AND activation.session_id IN (SELECT id FROM selected_session_ids)),
                   '[]'::jsonb
                 ) AS active_activations_json,
                 COALESCE(
                   (SELECT jsonb_agg(to_jsonb(binding)
                                     ORDER BY binding.session_id, binding.principal_id)
                    FROM session_principal_bindings binding
                    JOIN selected_session_ids selected ON selected.id = binding.session_id
                    WHERE binding.unbound_at IS NULL),
                   '[]'::jsonb
               ) AS principal_bindings_json
               FROM cognitive_contexts c
               WHERE c.id = $1"#;
        static CONTEXT_DB_DIRECTORY_SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        let directory_sql = CONTEXT_DB_DIRECTORY_SQL.get_or_init(|| {
            [
                directory_sql_prefix,
                context_db_mind_columns,
                directory_sql_suffix,
            ]
            .concat()
        });
        let mut consistent = if writable::is_branch(context_id) {
            Some(branch::begin_read(&self.pool).await?)
        } else {
            None
        };
        let query = sqlx::query(directory_sql.as_str())
            .bind(context_id)
            .bind(active_session_id)
            .bind(active_after)
            .bind(max_full_sessions)
            .bind(max_metadata_sessions)
            .bind(principal_ids)
            .bind(known_context_state_revision);
        let row = if let Some(tx) = consistent.as_deref_mut() {
            query.fetch_optional(tx).await?
        } else {
            query.fetch_optional(&self.pool).await?
        };

        let Some(row) = row else {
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
                )?,
            }),
            None => None,
        };
        let context_state = if writable::is_branch(context_id) {
            if let Some(head) = context_state_head
                .as_ref()
                .filter(|head| Some(head.revision) != request.known_context_state_revision)
            {
                branch::decode_branch(
                    consistent.as_deref_mut().ok_or("fork read view missing")?,
                    context_id,
                    row.get::<JsonValue, _>("context_db_mind_json"),
                    head,
                )
                .await?
            } else {
                None
            }
        } else {
            self.context_db.decode_context_state_snapshot_value(
                row.get::<JsonValue, _>("context_db_mind_json"),
            )?
        };
        if let Some(tx) = consistent.take() {
            tx.commit().await?;
        }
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
        ContextRuntimeDirectorySnapshot::from_components(
            postgres_snapshot_component(&row, "context_json")?,
            postgres_snapshot_component(&row, "cognitive_clock_json")?,
            context_state_head,
            context_state,
            postgres_snapshot_component::<ContextRuntimeSessionExclusions>(
                &row,
                "session_exclusions_json",
            )?,
            postgres_snapshot_component(&row, "sessions_json")?,
            postgres_snapshot_component(&row, "objectives_json")?,
            postgres_snapshot_component(&row, "work_assignments_json")?,
            postgres_snapshot_component(&row, "capability_bindings_json")?,
            postgres_snapshot_component(&row, "active_activations_json")?,
            postgres_snapshot_component(&row, "principal_bindings_json")?,
        )
        .map(Some)
    }

    async fn read_context_runtime_scheduler_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        delivery_thread_ids: &[String],
        recent_terminal_limit: usize,
        group_limit: usize,
    ) -> Result<ContextRuntimeSchedulerSnapshot, StoreError> {
        let recent_terminal_limit = i64::try_from(recent_terminal_limit)?;
        let group_limit = i64::try_from(group_limit)?;
        let row = sqlx::query(
            r#"WITH
               delivery_ids(id) AS (
                 SELECT unnest($2::text[])
               ),
               active_ids AS (
                 SELECT id, 0::SMALLINT AS projection_bucket,
                        created_at AS order_time, id AS order_id
                 FROM threads
                 WHERE context_id = $1 AND status = 'open'
                   AND session_id = ANY($5::text[])
               ),
               delivery_projection_ids AS (
                 SELECT thread.id, 1::SMALLINT AS projection_bucket,
                        ''::TEXT AS order_time, thread.id AS order_id
                 FROM threads thread
                 JOIN delivery_ids requested ON requested.id = thread.id
                 WHERE thread.context_id = $1
                   AND thread.session_id = ANY($5::text[])
                   AND thread.delivery_status IN ('pending', 'deferred')
                   AND NOT EXISTS (
                     SELECT 1 FROM active_ids active WHERE active.id = thread.id
                   )
               ),
               recent_candidates AS (
                 SELECT t.id, t.updated_at
                 FROM (SELECT DISTINCT unnest($5::text[]) AS id) s
                 CROSS JOIN LATERAL (
                   SELECT id, updated_at FROM threads
                   WHERE context_id = $1 AND session_id = s.id
                     AND status IN ('completed', 'failed', 'cancelled')
                   ORDER BY updated_at DESC, id LIMIT $3
                 ) t
                 ORDER BY t.updated_at DESC, t.id LIMIT $3
               ),
               recent_projection_ids AS (
                 SELECT thread.id, 2::SMALLINT AS projection_bucket,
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
                 LIMIT $4
               ),
               thread_rows AS (
                 SELECT projected.projection_bucket, projected.order_time,
                        projected.order_id,
                   (to_jsonb(thread) - ARRAY[
                     'status', 'lifetime', 'supervisor_kind', 'supervisor_id',
                     'supervision_generation', 'origin_evaluation_id',
                     'parent_thread_id', 'thread_group_id',
                     'completion_contract_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'lifecycle', thread.status,
                     'supervision', jsonb_build_object(
                       'lifetime', thread.lifetime,
                       'supervisor_kind', thread.supervisor_kind,
                       'supervisor_id', thread.supervisor_id,
                       'generation', thread.supervision_generation,
                       'origin_evaluation_id', thread.origin_evaluation_id,
                       'parent_thread_id', thread.parent_thread_id,
                       'thread_group_id', thread.thread_group_id,
                       'completion_contract', thread.completion_contract_json
                     )
                   ) AS value
                 FROM projected_ids projected
                 JOIN threads thread ON thread.id = projected.id
               ),
               group_rows AS (
                 SELECT group_record.created_at, group_record.id,
                   (to_jsonb(group_record) - ARRAY[
                     'completion_contract_json', 'terminal_summary_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'completion_contract', group_record.completion_contract_json,
                     'terminal_summary', group_record.terminal_summary_json
                   ) AS value
                 FROM projected_group_ids selected
                 JOIN thread_groups group_record ON group_record.id = selected.id
                 WHERE group_record.context_id = $1
               ),
               member_rows AS (
                 SELECT member.group_id, member.ordinal, member.thread_id,
                        to_jsonb(member) AS value
                 FROM projected_group_ids selected
                 JOIN thread_group_members member ON member.group_id = selected.id
                 JOIN threads child ON child.id = member.thread_id
                   AND child.session_id = ANY($5::text[])
               ),
               outcome_rows AS (
                 SELECT member.group_id, member.ordinal, outcome.created_at,
                   (to_jsonb(outcome) - ARRAY[
                     'outcome_id', 'event_id', 'artifact_refs_json',
                     'evidence_refs_json', 'check_results_json',
                     'unresolved_failures_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'id', outcome.outcome_id,
                     'result_event_id', outcome.event_id,
                     'artifact_refs', outcome.artifact_refs_json,
                     'evidence_refs', outcome.evidence_refs_json,
                     'check_results', outcome.check_results_json,
                     'unresolved_failures', outcome.unresolved_failures_json
                   ) AS value
                 FROM projected_group_ids selected
                 JOIN thread_group_members member ON member.group_id = selected.id
                 JOIN threads child ON child.id = member.thread_id
                   AND child.session_id = ANY($5::text[])
                 JOIN thread_outcomes outcome ON outcome.thread_id = member.thread_id
                   AND outcome.session_id = child.session_id
               ),
               schedule_rows AS (
                 SELECT COALESCE(schedule.not_before, schedule.created_at) AS due_at,
                        schedule.id,
                   (to_jsonb(schedule) - 'dependency_thread_ids_json')
                   || jsonb_build_object(
                     'dependency_thread_ids', schedule.dependency_thread_ids_json
                   ) AS value
                 FROM active_ids active
                 JOIN schedules schedule ON schedule.thread_id = active.id
                 WHERE schedule.status = 'queued'
               ),
               signal_rows AS (
                 SELECT signal.sequence, signal.id, to_jsonb(signal) AS value
                 FROM projected_ids projected
                 JOIN thread_signals signal ON signal.thread_id = projected.id
                 WHERE signal.status = 'pending'
               )
               SELECT
                 COALESCE((SELECT jsonb_agg(value ORDER BY
                   projection_bucket, order_time,
                   CASE WHEN projection_bucket = 2 THEN order_id END DESC,
                   CASE WHEN projection_bucket != 2 THEN order_id END)
                   FROM thread_rows), '[]'::jsonb) AS threads_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY created_at, id)
                   FROM group_rows), '[]'::jsonb) AS thread_groups_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY group_id, ordinal, thread_id)
                   FROM member_rows), '[]'::jsonb) AS thread_group_members_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY group_id, ordinal, created_at)
                   FROM outcome_rows), '[]'::jsonb) AS thread_outcomes_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY due_at, id)
                   FROM schedule_rows), '[]'::jsonb) AS schedules_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY sequence, id)
                   FROM signal_rows), '[]'::jsonb) AS thread_signals_json"#,
        )
        .bind(context_id)
        .bind(delivery_thread_ids)
        .bind(recent_terminal_limit)
        .bind(group_limit)
        .bind(session_ids)
        .fetch_one(&self.pool)
        .await?;

        ContextRuntimeSchedulerSnapshot::from_components(
            postgres_snapshot_component(&row, "threads_json")?,
            postgres_snapshot_component(&row, "thread_groups_json")?,
            postgres_snapshot_component(&row, "thread_group_members_json")?,
            postgres_snapshot_component(&row, "thread_outcomes_json")?,
            postgres_snapshot_component(&row, "schedules_json")?,
            postgres_snapshot_component(&row, "thread_signals_json")?,
        )
    }

    async fn read_context_activation_causality_snapshot(
        &self,
        context_id: &str,
        activation_id: &str,
        root_turn_id: &str,
        trigger_event_id: &str,
        turn_selections_scope: Option<(&str, u64, u64)>,
    ) -> Result<ContextActivationCausalitySnapshot, StoreError> {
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
                 WHERE context_id = $1 AND root_turn_id = $3
                 ORDER BY created_at, id
                 LIMIT 1
               ),
               target_thread AS (
                 SELECT id FROM threads WHERE context_id = $1 AND root_turn_id = $3
               ),
               turn_selection_counts AS (
                 SELECT COUNT(*) AS attempts,
                        COUNT(*) FILTER (WHERE e.payload->'calls' @> '[{"name":"context_tx"}]'::jsonb) AS maintenance
                 FROM events e
                 JOIN target_thread tt ON e.thread_id = tt.id
                 WHERE $5::text IS NOT NULL
                   AND e.context_id = $1
                   AND e.type = 'runtime_control' AND e.topic = 'runtime/tool_calls_selected'
                   AND e.session_id = $5 AND e.root_turn_id = $3
                   AND e.payload->'thread_generation' = to_jsonb($6::bigint)
                   AND e.sequence <= $7
               ),
               activation_signal_rows AS (
                 SELECT link.ordinal, to_jsonb(signal) AS value
                 FROM activation_signals link
                 JOIN thread_signals signal ON signal.id = link.signal_id
                 WHERE link.activation_id = $2
               )
               SELECT
                 COALESCE((SELECT jsonb_agg(value ORDER BY ordinal)
                   FROM activation_signal_rows), '[]'::jsonb)
                   AS activation_signals_json,
                 COALESCE((SELECT
                   (to_jsonb(thread) - ARRAY[
                     'status', 'lifetime', 'supervisor_kind', 'supervisor_id',
                     'supervision_generation', 'origin_evaluation_id',
                     'parent_thread_id', 'thread_group_id',
                     'completion_contract_json'
                   ]::TEXT[])
                   || jsonb_build_object(
                     'lifecycle', thread.status,
                     'supervision', jsonb_build_object(
                       'lifetime', thread.lifetime,
                       'supervisor_kind', thread.supervisor_kind,
                       'supervisor_id', thread.supervisor_id,
                       'generation', thread.supervision_generation,
                       'origin_evaluation_id', thread.origin_evaluation_id,
                       'parent_thread_id', thread.parent_thread_id,
                       'thread_group_id', thread.thread_group_id,
                       'completion_contract', thread.completion_contract_json
                     )
                   )
                   FROM threads thread
                   WHERE thread.context_id = $1 AND thread.root_turn_id = $3),
                   'null'::jsonb) AS thread_json,
                 COALESCE((SELECT jsonb_build_object(
                   'id', event.id, 'sequence', event.sequence,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', event.payload
                 ) FROM events event
                 WHERE event.context_id = $1 AND event.id = $4), 'null'::jsonb)
                   AS trigger_event_json,
                 COALESCE((SELECT jsonb_build_object(
                   'id', event.id, 'sequence', event.sequence,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', event.payload
                 ) FROM events event
                 WHERE event.context_id = $1 AND event.id = $3), 'null'::jsonb)
                   AS direct_root_event_json,
                 COALESCE((SELECT jsonb_build_object(
                   'id', event.id, 'sequence', event.sequence,
                   'timestamp', event.timestamp, 'actor', event.actor,
                   'type', event.type, 'topic', event.topic,
                   'payload', event.payload
                 ) FROM first_activation first
                 JOIN events event ON event.id = first.trigger_event_id
                 WHERE event.context_id = $1), 'null'::jsonb)
                   AS first_trigger_event_json,
                 COALESCE(
                   (SELECT event.sequence FROM events event
                    WHERE event.context_id = $1 AND event.id = $3),
                   (SELECT trigger_sequence FROM first_activation)
                 ) AS root_sequence,
                 (SELECT attempts FROM turn_selection_counts) AS turn_attempts,
                 (SELECT maintenance FROM turn_selection_counts) AS turn_maintenance"#,
        )
        .bind(context_id)
        .bind(activation_id)
        .bind(root_turn_id)
        .bind(trigger_event_id)
        .bind(selection_session)
        .bind(selection_generation)
        .bind(selection_through)
        .fetch_one(&self.pool)
        .await?;
        let thread = postgres_snapshot_component::<Option<ThreadRecord>>(&row, "thread_json")?;
        let direct_root_event =
            postgres_snapshot_component::<Option<Event>>(&row, "direct_root_event_json")?;
        let first_trigger_event =
            postgres_snapshot_component::<Option<Event>>(&row, "first_trigger_event_json")?;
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
            postgres_snapshot_component(&row, "activation_signals_json")?,
            thread,
            postgres_snapshot_component(&row, "trigger_event_json")?,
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
    ) -> Result<ContextExecutionResourcesSnapshot, StoreError> {
        let target_limit = i64::try_from(target_limit)?;
        let authorization_limit = i64::try_from(authorization_limit)?;
        let row = sqlx::query(
            r#"WITH
               background_job_rows AS (
                 SELECT job.created_at, job.id,
                   (to_jsonb(job) - ARRAY['request_json', 'result_refs_json']::TEXT[])
                   || jsonb_build_object(
                     'request', job.request_json,
                     'result_refs', job.result_refs_json
                   ) AS value
                 FROM execution_jobs job
                 WHERE job.context_id = $1 AND job.tool_name = 'exec/background'
                   AND job.session_id = ANY($5::text[])
                   AND job.status IN ('queued', 'waiting_approval', 'running')
               ),
               target_rows AS (
                 SELECT target.updated_at, target.id,
                   (to_jsonb(target) - ARRAY['capabilities_json', 'metadata_json']::TEXT[])
                   || jsonb_build_object(
                     'capabilities', target.capabilities_json,
                     'metadata', target.metadata_json
                   ) AS value
                 FROM execution_targets target
                 WHERE (($2::TEXT IS NULL AND target.owner_principal_id IS NULL)
                    OR ($2::TEXT IS NOT NULL AND (
                      target.owner_principal_id IS NULL OR target.owner_principal_id = $2
                    )))
                   AND target.id NOT LIKE 'browser-edge-%'
                 ORDER BY target.updated_at DESC, target.id
                 LIMIT $3
               ),
               authorization_rows AS (
                 SELECT auth.updated_at, auth.id, to_jsonb(auth) AS value
                 FROM execution_target_authorizations auth
                 WHERE $2::TEXT IS NOT NULL
                   AND auth.owner_principal_id = $2
                 ORDER BY auth.updated_at DESC, auth.id
                 LIMIT $4
               )
               SELECT
                 COALESCE((SELECT jsonb_agg(value ORDER BY created_at, id)
                   FROM background_job_rows), '[]'::jsonb) AS background_jobs_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY updated_at DESC, id)
                   FROM target_rows), '[]'::jsonb) AS execution_targets_json,
                 COALESCE((SELECT jsonb_agg(value ORDER BY updated_at DESC, id)
                   FROM authorization_rows), '[]'::jsonb) AS target_authorizations_json"#,
        )
        .bind(context_id)
        .bind(principal_id)
        .bind(target_limit)
        .bind(authorization_limit)
        .bind(session_ids)
        .fetch_one(&self.pool)
        .await?;
        ContextExecutionResourcesSnapshot::from_components(
            postgres_snapshot_component(&row, "background_jobs_json")?,
            postgres_snapshot_component(&row, "execution_targets_json")?,
            postgres_snapshot_component(&row, "target_authorizations_json")?,
        )
    }
}
