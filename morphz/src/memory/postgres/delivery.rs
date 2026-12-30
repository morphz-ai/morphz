use super::{
    append_direct_thread_signal_in_tx, append_event_in_tx, now_text, PostgresStore, StoreError,
};
use crate::event::{Event, TYPE_RUNTIME_WAKE, TYPE_SESSION_SIGNAL};
use crate::memory::{
    message_request_fingerprint, stable_thread_id, stable_thread_signal_id,
    BackgroundSessionWakeClaim, BackgroundThreadWakeClaim, DeliveryIngressStore,
    InterruptedDialogueTurn, MessageClaim, MessageDispatchMode, SessionSignalClaim,
    DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
};
use serde_json::{json, Value as JsonValue};
use sqlx::{Acquire, PgPool, Postgres, Row};
use std::collections::HashMap;

pub(super) async fn migrate(pool: &PgPool) -> Result<(), StoreError> {
    for statement in [
        r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_events_user_reply
           ON events((payload ->> 'objective_id'), (payload ->> 'reply_to_request_id'))
           WHERE payload ->> 'reply_to_request_id' IS NOT NULL"#,
        r#"CREATE TABLE IF NOT EXISTS session_message_requests (
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            client_message_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            request_fingerprint TEXT,
            created_at TEXT NOT NULL,
            PRIMARY KEY(session_id, client_message_id),
            UNIQUE(event_id)
        )"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_session_message_requests_event
           ON session_message_requests(event_id)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_session_message_requests_session_created
           ON session_message_requests(session_id, created_at DESC, event_id DESC)"#,
        r#"ALTER TABLE session_message_requests
           ADD COLUMN IF NOT EXISTS request_fingerprint TEXT"#,
    ] {
        sqlx::query(statement).execute(pool).await?;
    }
    Ok(())
}

async fn append_dialogue_signal_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    agent_id: &str,
    context_id: &str,
    session_id: &str,
    event: &Event,
    sequence: i64,
    dispatch_mode: MessageDispatchMode,
) -> Result<(), StoreError> {
    let principal_id = event
        .payload
        .get("principal_id")
        .and_then(JsonValue::as_str);
    let requested_target_id = event.payload.get("target_id").and_then(JsonValue::as_str);
    let response_annotations = crate::memory::response_annotations_from_payload(&event.payload)?;
    let batch_limit = i64::try_from(DEFAULT_THREAD_SIGNAL_BATCH_LIMIT)?;
    let now = now_text();

    // The interrupt transaction already created this replacement in order to
    // replay input Signals without violating their Thread foreign key. Reuse
    // only the exact untouched route; typed formats remain outside the legacy
    // queued/pending user_message batching contract below.
    let replacement =
        if dispatch_mode == MessageDispatchMode::Interrupt && crate::event::is_input_event(event) {
            sqlx::query(
                r#"SELECT thread.generation,
                  (thread.agent_id = $1 AND thread.context_id = $2
                   AND thread.session_id = $3 AND thread.root_turn_id = $4
                   AND thread.generation = 1 AND thread.kind = 'dialogue_turn'
                   AND thread.status = 'open' AND thread.control_state = 'active'
                   AND thread.executor_kind = 'self' AND thread.executor_id IS NULL
                   AND thread.lifetime = 'durable' AND thread.supervisor_kind = 'runtime'
                   AND thread.supervisor_id = 'dialogue-router'
                   AND thread.supervision_generation = 1
                   AND thread.initiating_principal_id IS NOT DISTINCT FROM $5
                   AND (thread.target_id IS NULL OR thread.target_id IS NOT DISTINCT FROM $6)
                   AND thread.model_alias IS NOT DISTINCT FROM $7
                   AND thread.reasoning_effort IS NOT DISTINCT FROM $8
                   AND thread.response_annotations = $9
                   AND NOT EXISTS (
                     SELECT 1 FROM thread_activations activation
                     WHERE activation.root_turn_id = thread.root_turn_id
                       AND activation.generation = thread.generation
                   )) AS matches_input
               FROM threads thread WHERE thread.id = $10 FOR UPDATE OF thread"#,
            )
            .bind(agent_id)
            .bind(context_id)
            .bind(session_id)
            .bind(&event.id)
            .bind(principal_id)
            .bind(requested_target_id)
            .bind(event.payload.get("model_alias").and_then(JsonValue::as_str))
            .bind(
                event
                    .payload
                    .get("reasoning_effort")
                    .and_then(JsonValue::as_str),
            )
            .bind(response_annotations.as_str())
            .bind(stable_thread_id(&event.id))
            .fetch_optional(&mut **tx)
            .await?
        } else {
            None
        };
    if replacement
        .as_ref()
        .is_some_and(|row| !row.get::<bool, _>("matches_input"))
    {
        return Err("Interrupt replacement Thread does not match the accepted input route".into());
    }

    let queued = if replacement.is_none()
        && dispatch_mode == MessageDispatchMode::Interrupt
        && event.event_type == crate::event::TYPE_USER_MESSAGE
        && !event
            .payload
            .contains_key(crate::permission::write_roots::KEY)
    {
        sqlx::query(
            r#"SELECT activation.id AS activation_id, thread.id AS thread_id,
                  thread.generation AS thread_generation
           FROM thread_activations activation
           JOIN threads thread
             ON thread.root_turn_id = activation.root_turn_id
            AND thread.generation = activation.generation
           LEFT JOIN events root_event ON root_event.id = thread.root_turn_id
           WHERE activation.session_id = $1
             AND activation.status = 'queued'
             AND activation.trigger_kind = 'chat/user_message'
             AND root_event.type = 'user_message'
             AND root_event.topic = 'chat/user_message'
             AND (root_event.payload -> 'request_write_roots') IS NULL
             AND thread.kind = 'dialogue_turn'
             AND thread.status = 'open'
             AND thread.control_state = 'active'
             AND COALESCE(root_event.payload ->> 'dispatch_mode', 'interrupt') = 'interrupt'
             AND (
               SELECT COUNT(*) FROM activation_signals links
               WHERE links.activation_id = activation.id
             ) < $2
             AND activation.initiating_principal_id IS NOT DISTINCT FROM $3
             AND ($4 IS NULL OR thread.target_id IS NULL OR thread.target_id = $4)
             AND (root_event.payload ->> 'model_alias') IS NOT DISTINCT FROM $5
             AND (root_event.payload ->> 'reasoning_effort') IS NOT DISTINCT FROM $6
             AND thread.response_annotations = $7
           ORDER BY activation.trigger_sequence, activation.id
           LIMIT 1
           FOR UPDATE OF activation, thread"#,
        )
        .bind(session_id)
        .bind(batch_limit)
        .bind(principal_id)
        .bind(requested_target_id)
        .bind(event.payload.get("model_alias").and_then(JsonValue::as_str))
        .bind(
            event
                .payload
                .get("reasoning_effort")
                .and_then(JsonValue::as_str),
        )
        .bind(response_annotations.as_str())
        .fetch_optional(&mut **tx)
        .await?
    } else {
        None
    };

    let (thread_id, thread_generation, activation_id) = if let Some(row) = replacement {
        (
            stable_thread_id(&event.id),
            row.get::<i64, _>("generation"),
            None,
        )
    } else if let Some(row) = queued {
        (
            row.get::<String, _>("thread_id"),
            row.get::<i64, _>("thread_generation"),
            Some(row.get::<String, _>("activation_id")),
        )
    } else {
        let pending = if dispatch_mode == MessageDispatchMode::Interrupt
            && event.event_type == crate::event::TYPE_USER_MESSAGE
            && !event
                .payload
                .contains_key(crate::permission::write_roots::KEY)
        {
            sqlx::query(
                r#"SELECT thread.id AS thread_id, thread.generation AS thread_generation
               FROM threads thread
               JOIN thread_signals signal ON signal.thread_id = thread.id
               LEFT JOIN events root_event ON root_event.id = thread.root_turn_id
               WHERE thread.session_id = $1
                 AND thread.kind = 'dialogue_turn'
                 AND thread.status = 'open'
                 AND thread.control_state = 'active'
                 AND signal.status = 'pending'
                 AND root_event.type = 'user_message'
                 AND root_event.topic = 'chat/user_message'
             AND (root_event.payload -> 'request_write_roots') IS NULL
                 AND COALESCE(root_event.payload ->> 'dispatch_mode', 'interrupt') = 'interrupt'
                 AND thread.initiating_principal_id IS NOT DISTINCT FROM $2
                 AND ($3 IS NULL OR thread.target_id IS NULL OR thread.target_id = $3)
                 AND (root_event.payload ->> 'model_alias') IS NOT DISTINCT FROM $5
                 AND (root_event.payload ->> 'reasoning_effort') IS NOT DISTINCT FROM $6
                 AND thread.response_annotations = $7
                 AND NOT EXISTS (
                   SELECT 1 FROM thread_activations activation
                   WHERE activation.root_turn_id = thread.root_turn_id
                     AND activation.generation = thread.generation
                     AND activation.status IN ('queued', 'running')
                 )
               GROUP BY thread.id, thread.generation
               HAVING COUNT(*) < $4
               ORDER BY MIN(signal.sequence), thread.id
               LIMIT 1"#,
            )
            .bind(session_id)
            .bind(principal_id)
            .bind(requested_target_id)
            .bind(batch_limit)
            .bind(event.payload.get("model_alias").and_then(JsonValue::as_str))
            .bind(
                event
                    .payload
                    .get("reasoning_effort")
                    .and_then(JsonValue::as_str),
            )
            .bind(response_annotations.as_str())
            .fetch_optional(&mut **tx)
            .await?
        } else {
            None
        };
        if let Some(row) = pending {
            (
                row.get::<String, _>("thread_id"),
                row.get::<i64, _>("thread_generation"),
                None,
            )
        } else {
            let thread_id = stable_thread_id(&event.id);
            sqlx::query(
                r#"INSERT INTO threads
                   (id, revision, generation, agent_id, context_id, session_id,
                    initiating_principal_id, root_turn_id, kind, status, control_state,
                    executor_kind, target_id, lifetime, supervisor_kind, supervisor_id,
                    supervision_generation, completion_contract_json, delivery_status,
                    created_at, updated_at, model_alias, reasoning_effort, response_annotations)
                   VALUES ($1, 1, 1, $2, $3, $4, $5, $6, 'dialogue_turn', 'open',
                           'active', 'self', $7, 'durable', 'runtime', 'dialogue-router', 1,
                           '{}'::jsonb, 'none', $8, $8, $9, $10, $11)"#,
            )
            .bind(&thread_id)
            .bind(agent_id)
            .bind(context_id)
            .bind(session_id)
            .bind(principal_id)
            .bind(&event.id)
            .bind(requested_target_id)
            .bind(&now)
            .bind(event.payload.get("model_alias").and_then(JsonValue::as_str))
            .bind(
                event
                    .payload
                    .get("reasoning_effort")
                    .and_then(JsonValue::as_str),
            )
            .bind(response_annotations.as_str())
            .execute(&mut **tx)
            .await?;
            (thread_id, 1, None)
        }
    };

    if let Some(requested_target_id) = requested_target_id {
        let current_target_id = sqlx::query_scalar::<_, Option<String>>(
            "SELECT target_id FROM threads WHERE id = $1 FOR UPDATE",
        )
        .bind(&thread_id)
        .fetch_one(&mut **tx)
        .await?;
        match current_target_id.as_deref() {
            Some(current) if current == requested_target_id => {}
            Some(current) => {
                return Err(format!(
                    "Dialogue Thread '{}' is already bound to Execution Target '{}' and cannot accept message Target '{}'",
                    thread_id, current, requested_target_id
                )
                .into());
            }
            None => {
                let updated = sqlx::query(
                    "UPDATE threads SET target_id = $1, revision = revision + 1, updated_at = $2 WHERE id = $3 AND target_id IS NULL",
                )
                .bind(requested_target_id)
                .bind(&now)
                .bind(&thread_id)
                .execute(&mut **tx)
                .await?;
                if updated.rows_affected() != 1 {
                    return Err(format!(
                        "Dialogue Thread '{}' Target binding changed concurrently",
                        thread_id
                    )
                    .into());
                }
            }
        }
    }

    let signal_id = stable_thread_signal_id(&event.id);
    let status = if activation_id.is_some() {
        "claimed"
    } else {
        "pending"
    };
    sqlx::query(
        r#"INSERT INTO thread_signals
           (id, thread_id, thread_generation, event_id, principal_id, sequence, kind,
            parent_activation_id, status, created_at, claimed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10)"#,
    )
    .bind(&signal_id)
    .bind(&thread_id)
    .bind(thread_generation)
    .bind(&event.id)
    .bind(principal_id)
    .bind(sequence)
    .bind(&event.topic)
    .bind(status)
    .bind(&now)
    .bind(activation_id.as_ref().map(|_| now.as_str()))
    .execute(&mut **tx)
    .await?;

    if let Some(activation_id) = activation_id {
        let ordinal: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(ordinal), -1) + 1 FROM activation_signals WHERE activation_id = $1",
        )
        .bind(&activation_id)
        .fetch_one(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT INTO activation_signals (activation_id, signal_id, ordinal) VALUES ($1, $2, $3)",
        )
        .bind(activation_id)
        .bind(signal_id)
        .bind(ordinal)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn interrupt_dialogue_turn_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    agent_id: &str,
    context_id: &str,
    session_id: &str,
    event: &mut Event,
) -> Result<Option<InterruptedDialogueTurn>, StoreError> {
    // A context_tx pass completes its Activation, not its DialogueTurn.
    // Follow the current Thread generation rather than the original user's
    // activation_signals link. Include queued continuations and the durable
    // receipt handoff before a successor Activation has been materialized.
    let requested = crate::session_io::interruption::handle(event);
    // Interrupt moves the previous inputs to a replacement Thread. Unscoped
    // interrupts never cross request-specific filesystem authority; an explicit
    // conditional interrupt (`interrupt_if_pending`) may only replace a
    // same-principal predecessor carrying identical resolved write_roots with
    // an active thread lease.
    if requested.is_none()
        && event
            .payload
            .contains_key(crate::permission::write_roots::KEY)
    {
        return Ok(None);
    }
    let predecessor = match requested {
        Some(id) => sqlx::query_scalar::<_, String>(
            "SELECT event_id FROM session_message_requests WHERE session_id = $1 AND client_message_id = $2 AND lane_id IS NULL",
        )
        .bind(session_id)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?,
        None => sqlx::query_scalar::<_, String>(
            "SELECT event_id FROM session_message_requests WHERE session_id = $1 AND event_id != $2 AND lane_id IS NULL ORDER BY created_at DESC, event_id DESC LIMIT 1",
        )
        .bind(session_id)
        .bind(&event.id)
        .fetch_optional(&mut **tx)
        .await?,
    };
    let Some(predecessor) = predecessor else {
        return Ok(None);
    };
    let thinking = sqlx::query(
        r#"WITH predecessor AS (SELECT $2::text AS event_id)
           SELECT activation.id AS activation_id,
                  activation.root_turn_id AS root_turn_id,
                  thread.id AS thread_id,
                  thread.generation AS thread_generation,
                  thread.initiating_principal_id AS interrupt_principal,
                  authority.payload -> 'request_write_roots' AS authority_write_roots
           FROM predecessor
           JOIN thread_signals signal ON signal.event_id = predecessor.event_id
           JOIN threads thread
             ON thread.id = signal.thread_id
            AND thread.generation = signal.thread_generation
           JOIN events authority ON authority.id = thread.root_turn_id
           JOIN thread_activations activation
             ON activation.root_turn_id = thread.root_turn_id
            AND activation.generation = thread.generation
           WHERE activation.session_id = $1
             AND (
               activation.status = 'running'
               OR (activation.status = 'queued' AND ($3 OR activation.parent_activation_id IS NOT NULL))
               OR (activation.status = 'completed' AND EXISTS (
                 SELECT 1 FROM thread_signals receipt
                 WHERE receipt.thread_id = thread.id
                   AND receipt.thread_generation = thread.generation
                   AND receipt.parent_activation_id = activation.id
                   AND receipt.kind = 'chat/tool_output'
                   AND receipt.status = 'pending'
               ))
             )
             AND activation.dialogue_lane_released_at IS NULL
             AND thread.kind = 'dialogue_turn'
             AND thread.status = 'open'
             AND thread.control_state = 'active'
             AND NOT EXISTS (
               SELECT 1 FROM thread_activations released
               WHERE released.root_turn_id = thread.root_turn_id
                 AND released.generation = thread.generation
                 AND released.dialogue_lane_released_at IS NOT NULL
             )
           ORDER BY CASE activation.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
                    activation.created_at DESC, activation.id
           LIMIT 1
           FOR UPDATE OF activation, thread, signal"#,
    )
    .bind(session_id)
    .bind(&predecessor)
    .bind(requested.is_some())
    .fetch_optional(&mut **tx)
    .await?;
    let row = if let Some(row) = thinking {
        row
    } else {
        // A Provider wait terminalizes only the physical Activation. The
        // logical DialogueTurn remains open behind a durable Resource
        // dependency, so a running-only interrupt would let recovery replay
        // an obsolete user turn after newer turns have completed.
        //
        // Include an already-satisfied dependency to fence the narrow race in
        // which recovery wrote its direct Signal before this transaction
        // acquired the dependency/Thread row locks. Execution that has
        // released the dialogue lane remains deliberately out of scope.
        let waiting = sqlx::query(
            r#"WITH predecessor AS (SELECT $2::text AS event_id)
               SELECT COALESCE(
                        (
                          SELECT current.id
                          FROM thread_activations current
                          WHERE current.root_turn_id = thread.root_turn_id
                            AND current.generation = thread.generation
                            AND current.status IN ('queued', 'running')
                            AND current.dialogue_lane_released_at IS NULL
                          ORDER BY CASE current.status WHEN 'running' THEN 0 ELSE 1 END,
                                   current.created_at DESC, current.id
                          LIMIT 1
                        ),
                        dependency.metadata_json ->> 'activation_id'
                      ) AS activation_id,
                      waiting_activation.root_turn_id AS root_turn_id,
                      thread.id AS thread_id,
                      thread.generation AS thread_generation,
                      thread.initiating_principal_id AS interrupt_principal,
                      authority.payload -> 'request_write_roots' AS authority_write_roots
               FROM predecessor
               JOIN thread_signals signal ON signal.event_id = predecessor.event_id
               JOIN threads thread
                 ON thread.id = signal.thread_id
                AND thread.generation = signal.thread_generation
               JOIN events authority ON authority.id = thread.root_turn_id
               JOIN scheduler_dependencies dependency
                 ON dependency.owner_kind = 'thread'
                AND dependency.owner_id = thread.id
                AND dependency.owner_generation = thread.generation
                AND dependency.dependency_kind = 'resource'
                AND dependency.required = TRUE
                AND dependency.status IN ('pending', 'satisfied')
                AND dependency.metadata_json ->> 'source' = 'provider_wait'
               JOIN thread_activations waiting_activation
                 ON waiting_activation.id = dependency.metadata_json ->> 'activation_id'
                AND waiting_activation.root_turn_id = thread.root_turn_id
                AND waiting_activation.generation = thread.generation
               WHERE thread.session_id = $1
                 AND thread.kind = 'dialogue_turn'
                 AND thread.status = 'open'
                 AND thread.control_state = 'active'
                 AND waiting_activation.status = 'completed'
                 AND NOT EXISTS (
                   SELECT 1
                   FROM thread_activations released
                   WHERE released.root_turn_id = thread.root_turn_id
                     AND released.generation = thread.generation
                     AND released.dialogue_lane_released_at IS NOT NULL
                 )
               ORDER BY CASE dependency.status WHEN 'pending' THEN 0 ELSE 1 END,
                        dependency.created_at DESC, dependency.id
               LIMIT 1
               FOR UPDATE OF dependency, thread, signal, waiting_activation"#,
        )
        .bind(session_id)
        .bind(&predecessor)
        .fetch_optional(&mut **tx)
        .await?;
        let waiting = if waiting.is_none() && requested.is_some() {
            sqlx::query(
                r#"SELECT CAST(NULL AS TEXT) AS activation_id,
                          thread.root_turn_id AS root_turn_id, thread.id AS thread_id,
                          thread.generation AS thread_generation,
                          thread.initiating_principal_id AS interrupt_principal,
                          authority.payload -> 'request_write_roots' AS authority_write_roots
                   FROM threads thread
                   JOIN events authority ON authority.id = thread.root_turn_id
                   JOIN thread_signals signal
                     ON signal.thread_id = thread.id AND signal.thread_generation = thread.generation
                   WHERE thread.session_id = $1
                     AND thread.root_turn_id = $2
                     AND signal.event_id = thread.root_turn_id AND signal.status = 'pending'
                     AND thread.kind = 'dialogue_turn' AND thread.status = 'open'
                     AND thread.control_state = 'active'
                     AND NOT EXISTS (
                       SELECT 1 FROM thread_activations activation
                       WHERE activation.root_turn_id = thread.root_turn_id
                         AND activation.generation = thread.generation
                     )
                   FOR UPDATE OF thread, signal"#,
            )
            .bind(session_id)
            .bind(&predecessor)
            .fetch_optional(&mut **tx)
            .await?
        } else {
            waiting
        };
        let Some(row) = waiting else {
            return Ok(None);
        };
        row
    };

    if requested.is_some()
        && (row.get::<String, _>("root_turn_id") != predecessor
            || row
                .get::<Option<String>, _>("interrupt_principal")
                .as_deref()
                != event
                    .payload
                    .get("principal_id")
                    .and_then(JsonValue::as_str))
    {
        return Ok(None);
    }
    let authority_write_roots: Option<JsonValue> = row.get("authority_write_roots");
    if !crate::permission::write_roots::same_request_authority(
        &event.payload,
        authority_write_roots.as_ref(),
    ) {
        return Ok(None);
    }
    if event
        .payload
        .contains_key(crate::permission::write_roots::KEY)
    {
        let lease_id = crate::permission::write_roots::lease_id(&predecessor);
        let active_lease = sqlx::query_scalar::<_, i64>(
            "SELECT 1 FROM capability_leases WHERE id = $1 AND status = 'active' LIMIT 1",
        )
        .bind(&lease_id)
        .fetch_optional(&mut **tx)
        .await?;
        if active_lease.is_none() {
            return Ok(None);
        }
    }
    let interrupted = InterruptedDialogueTurn {
        reply_event_id: None,
        activation_id: row.get("activation_id"),
        root_turn_id: row.get("root_turn_id"),
        thread_id: row.get("thread_id"),
    };
    let thread_generation = row.get::<i64, _>("thread_generation");
    if crate::session_io::interruption::protect_output(event, &interrupted, thread_generation) {
        return Ok(None);
    }
    let replacement_thread_id = stable_thread_id(&event.id);
    let principal_id = event
        .payload
        .get("principal_id")
        .and_then(JsonValue::as_str);
    let now = now_text();
    {
        sqlx::query(
            r#"INSERT INTO threads
               (id, revision, generation, agent_id, context_id, session_id,
                initiating_principal_id, root_turn_id, kind, status, control_state,
                executor_kind, lifetime, supervisor_kind, supervisor_id,
                supervision_generation, completion_contract_json, delivery_status,
                created_at, updated_at, model_alias, reasoning_effort, response_annotations)
               VALUES ($1, 1, 1, $2, $3, $4, $5, $6, 'dialogue_turn', 'open',
                       'active', 'self', 'durable', 'runtime', 'dialogue-router', 1,
                       '{}'::jsonb, 'none', $7, $7, $8, $9, $10)"#,
        )
        .bind(&replacement_thread_id)
        .bind(agent_id)
        .bind(context_id)
        .bind(session_id)
        .bind(principal_id)
        .bind(&event.id)
        .bind(&now)
        .bind(event.payload.get("model_alias").and_then(JsonValue::as_str))
        .bind(
            event
                .payload
                .get("reasoning_effort")
                .and_then(JsonValue::as_str),
        )
        .bind(crate::memory::response_annotations_from_payload(&event.payload)?.as_str())
        .execute(&mut **tx)
        .await?;
    }

    {
        // Retire every still-local continuation and pending dependency
        // in the same transaction as the logical Thread cancellation.
        sqlx::query(
            r#"UPDATE thread_activations
               SET revision = revision + 1, status = 'cancelled', claimed_by = NULL,
                   lease_expires_at = NULL, updated_at = $1
               WHERE root_turn_id = $2 AND generation = $3
                 AND status IN ('queued', 'running')
                 AND dialogue_lane_released_at IS NULL"#,
        )
        .bind(&now)
        .bind(&interrupted.root_turn_id)
        .bind(thread_generation)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            r#"UPDATE scheduler_dependencies
               SET status = 'cancelled', updated_at = $1
               WHERE owner_kind = 'thread' AND owner_id = $2
                 AND owner_generation = $3 AND status = 'pending'"#,
        )
        .bind(&now)
        .bind(&interrupted.thread_id)
        .bind(thread_generation)
        .execute(&mut **tx)
        .await?;
    }
    let thread = sqlx::query(
        r#"UPDATE threads
           SET revision = revision + 1, status = 'cancelled', updated_at = $1
           WHERE id = $2 AND generation = $3 AND kind = 'dialogue_turn'
             AND status = 'open'"#,
    )
    .bind(&now)
    .bind(&interrupted.thread_id)
    .bind(thread_generation)
    .execute(&mut **tx)
    .await?;
    if thread.rows_affected() != 1 {
        return Err("DialogueTurn terminated while being interrupted".into());
    }

    sqlx::query(
        r#"DELETE FROM activation_signals
           WHERE signal_id IN (
               SELECT id FROM thread_signals
               WHERE thread_id = $1 AND thread_generation = $2
                 AND kind = 'chat/user_message'
             )"#,
    )
    .bind(&interrupted.thread_id)
    .bind(thread_generation)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r#"UPDATE thread_signals
           SET thread_id = $1, thread_generation = 1, status = 'pending',
               claimed_at = NULL, acknowledged_at = NULL,
               parent_activation_id = NULL
           WHERE thread_id = $2 AND thread_generation = $3
             AND kind = 'chat/user_message'
             AND status IN ('pending', 'claimed', 'acknowledged')"#,
    )
    .bind(&replacement_thread_id)
    .bind(&interrupted.thread_id)
    .bind(thread_generation)
    .execute(&mut **tx)
    .await?;

    Ok(Some(interrupted))
}

/// One-round-trip PostgreSQL ingress for the overwhelmingly common case: a
/// new independent DialogueTurn with no cross-Session references.  Every CTE
/// is linked through `RETURNING`, so either the complete Event/Thread/Signal
/// authority commits or the statement leaves no partial state.
///
/// `None` is an intentional request to use the general transactional path.
/// It covers retired attention (which must append a second restore Event), a
/// legacy idempotency row missing its fingerprint, and the narrow READ
/// COMMITTED race where another statement's conflicting request was not in
/// this statement's initial snapshot.
async fn claim_parallel_message_fast_path(
    store: &PostgresStore,
    session_id: &str,
    client_message_id: &str,
    event: &Event,
    request_fingerprint: &str,
) -> Result<Option<MessageClaim>, StoreError> {
    let event_session_id = event
        .payload
        .get("session_id")
        .and_then(JsonValue::as_str)
        .ok_or("用户消息缺少 session_id")?;
    let event_context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .ok_or("用户消息缺少 context_id")?;
    if event_session_id != session_id {
        return Err(format!(
            "消息路由与 Session Registry 不一致：请求 Session='{}'，Event Session='{}'",
            session_id, event_session_id
        )
        .into());
    }
    let event_principal_id = event
        .payload
        .get("principal_id")
        .and_then(JsonValue::as_str)
        .ok_or("用户消息缺少 principal_id")?;
    let requested_target_id = event.payload.get("target_id").and_then(JsonValue::as_str);
    let command_now = now_text();
    let event_timestamp = event
        .timestamp
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let encounter_id = format!("principal_encounter_{}", event.id);
    let thread_id = stable_thread_id(&event.id);
    let signal_id = stable_thread_signal_id(&event.id);
    // Use the shared Event classifier even though this statement only admits
    // inputs. The sequence is supplied by event_insert inside the same CTE.
    let timeline = crate::memory::session_timeline::classify(event, 0);
    let mut connection = store.acquire_observed("claim_message").await?;
    let statement_started = std::time::Instant::now();
    let row = sqlx::query(
        r#"WITH
           locked_session AS MATERIALIZED (
             SELECT id, agent_id, context_id, status, attention_state
             FROM sessions WHERE id = $1 FOR UPDATE
           ),
           authority AS MATERIALIZED (
             SELECT session.id, session.agent_id, session.context_id, session.status,
                    session.attention_state,
                    EXISTS(
                      SELECT 1 FROM session_principal_bindings binding
                      WHERE binding.session_id = session.id
                        AND binding.principal_id = $2
                        AND binding.unbound_at IS NULL
                      FOR SHARE
                    ) AS principal_is_bound
             FROM locked_session session
           ),
           request_insert AS (
             INSERT INTO session_message_requests
               (session_id, client_message_id, event_id, request_fingerprint, created_at)
             SELECT $1, $3, $4, $5, $6
             FROM authority
             WHERE status <> 'archived'
               AND attention_state <> 'retired'
               AND principal_is_bound
               AND context_id = $7
               AND $17 = $1
             ON CONFLICT(session_id, client_message_id) DO NOTHING
             RETURNING event_id, request_fingerprint
           ),
           first_encounter AS (
             INSERT INTO principal_context_encounters
               (context_id, principal_id, encounter_id, first_event_id,
                first_session_id, first_seen_at)
             SELECT $7, $2, $8, $4, $1, $9
             FROM request_insert
             ON CONFLICT(context_id, principal_id) DO NOTHING
             RETURNING encounter_id
           ),
           event_insert AS (
             INSERT INTO events
               (id, timestamp, actor, type, topic, context_id, session_id,
                thread_id, activation_id, root_turn_id, objective_id, payload)
             SELECT $4, $9, $10, $11, $12, $7, $1,
                    $18, $19, $20, $21,
                    $13::jsonb || COALESCE(
                      (SELECT jsonb_build_object(
                         'principal_first_seen_in_context', true,
                         'principal_encounter_id', encounter_id
                       ) FROM first_encounter),
                      '{}'::jsonb
                    )
             FROM request_insert
             RETURNING sequence, payload
           ),
           timeline_insert AS (
             INSERT INTO session_message_timeline
               (session_id, entry_id, source_event_id, source_sequence,
                root_turn_id, attempt_id, visible_at_micros,
                output_visible_at_micros, display_kind, is_final)
             SELECT $1, $22, $4, event_insert.sequence, $23, $24, $25,
                    NULL, 'input', TRUE
             FROM event_insert
             WHERE $22::text IS NOT NULL
             ON CONFLICT(session_id, entry_id) DO NOTHING
             RETURNING entry_id
           ),
           recall_insert AS (
             INSERT INTO recall_projection_outbox
               (context_id, document_kind, document_id, generation, document_json,
                status, attempts, available_at, created_at, updated_at)
             SELECT $7, 'event', $4, 1, jsonb_build_object('retired', false),
                    'pending', 0, $6, $6, $6
             FROM event_insert
             ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
               generation = recall_projection_outbox.generation + 1,
               document_json = EXCLUDED.document_json,
               status = 'pending', attempts = 0,
               available_at = EXCLUDED.available_at,
               claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
               updated_at = EXCLUDED.updated_at
             RETURNING document_id
           ),
           projection_insert AS (
             INSERT INTO session_projections
               (event_id, context_id, session_id, event_sequence)
             SELECT $4, $7, $1, event_insert.sequence
             FROM event_insert
             ON CONFLICT(event_id) DO NOTHING
             RETURNING event_id
           ),
           thread_insert AS (
             INSERT INTO threads
               (id, revision, generation, agent_id, context_id, session_id,
                initiating_principal_id, root_turn_id, kind, status, control_state,
                executor_kind, target_id, lifetime, supervisor_kind, supervisor_id,
                supervision_generation, completion_contract_json, delivery_status,
                created_at, updated_at, model_alias, reasoning_effort, response_annotations)
             SELECT $14, 1, 1, authority.agent_id, $7, $1, $2, $4,
                    'dialogue_turn', 'open', 'active', 'self', $15,
                    'durable', 'runtime', 'dialogue-router', 1, '{}'::jsonb,
                    'none', $6, $6,
                    event_insert.payload ->> 'model_alias',
                    event_insert.payload ->> 'reasoning_effort',
                    COALESCE(event_insert.payload ->> 'response_annotations', 'off')
             FROM event_insert CROSS JOIN authority
             RETURNING id, generation
           ),
           signal_insert AS (
             INSERT INTO thread_signals
               (id, thread_id, thread_generation, event_id, principal_id,
                sequence, kind, parent_activation_id, status, created_at, claimed_at)
             SELECT $16, thread_insert.id, thread_insert.generation, $4, $2,
                    event_insert.sequence, $12, NULL, 'pending', $6, NULL
             FROM event_insert CROSS JOIN thread_insert
             RETURNING id
           ),
           session_touch AS (
             UPDATE sessions session
             SET updated_at = $9, last_activity_at = $9
             FROM signal_insert
             WHERE session.id = $1
             RETURNING session.id
           )
           SELECT authority.agent_id, authority.context_id, authority.status,
                  authority.attention_state, authority.principal_is_bound,
                  EXISTS(SELECT 1 FROM event_insert) AS accepted,
                  (SELECT payload FROM event_insert) AS accepted_payload,
                  COALESCE(
                    (SELECT event_id FROM request_insert),
                    (SELECT request.event_id FROM session_message_requests request
                     WHERE request.session_id = $1 AND request.client_message_id = $3)
                  ) AS existing_event_id,
                  COALESCE(
                    (SELECT request_fingerprint FROM request_insert),
                    (SELECT request.request_fingerprint FROM session_message_requests request
                     WHERE request.session_id = $1 AND request.client_message_id = $3)
                  ) AS existing_fingerprint,
                  (SELECT COUNT(*) FROM recall_insert) AS recall_rows,
                  (SELECT COUNT(*) FROM projection_insert) AS projection_rows,
                  (SELECT COUNT(*) FROM timeline_insert) AS timeline_rows,
                  (SELECT COUNT(*) FROM session_touch) AS touched_sessions
           FROM authority"#,
    )
    .bind(session_id)
    .bind(event_principal_id)
    .bind(client_message_id)
    .bind(&event.id)
    .bind(request_fingerprint)
    .bind(&command_now)
    .bind(event_context_id)
    .bind(&encounter_id)
    .bind(&event_timestamp)
    .bind(&event.actor)
    .bind(&event.event_type)
    .bind(&event.topic)
    .bind(JsonValue::Object(event.payload.clone()))
    .bind(&thread_id)
    .bind(requested_target_id)
    .bind(&signal_id)
    .bind(event_session_id)
    .bind(crate::memory::causal_payload_string(event, "thread_id"))
    .bind(crate::memory::causal_payload_string(event, "activation_id"))
    .bind(crate::memory::causal_payload_string(event, "root_turn_id"))
    .bind(crate::memory::causal_payload_string(event, "objective_id"))
    .bind(timeline.as_ref().map(|entry| entry.entry_id.as_str()))
    .bind(timeline.as_ref().map(|entry| entry.root_turn_id.as_str()))
    .bind(
        timeline
            .as_ref()
            .and_then(|entry| entry.attempt_id.as_deref()),
    )
    .bind(timeline.as_ref().map(|entry| entry.visible_at_micros))
    .fetch_optional(&mut *connection)
    .await;
    store.observability.record_storage_statement(
        "postgres",
        "claim_message",
        statement_started.elapsed(),
        if row.is_ok() { "ok" } else { "error" },
    );
    let row = row?;

    let Some(row) = row else {
        return Err(format!("Session '{session_id}' 不存在").into());
    };
    let registry_context_id = row.get::<String, _>("context_id");
    if event_session_id != session_id || event_context_id != registry_context_id {
        return Err(format!(
            "消息路由与 Session Registry 不一致：请求 Session='{}'，Event Session='{}'，Event Context='{}'，Registry Context='{}'",
            session_id, event_session_id, event_context_id, registry_context_id
        )
        .into());
    }
    if row.get::<String, _>("status") == "archived" {
        return Ok(Some(MessageClaim::InactiveSession));
    }
    if !row.get::<bool, _>("principal_is_bound") {
        return Ok(Some(MessageClaim::ForbiddenPrincipal {
            principal_id: event_principal_id.to_string(),
        }));
    }
    if row.get::<bool, _>("accepted") {
        let payload = row
            .get::<Option<JsonValue>, _>("accepted_payload")
            .and_then(|payload| payload.as_object().cloned())
            .ok_or("PostgreSQL 原子消息入口没有返回 Event payload")?;
        let mut claimed_event = event.clone();
        claimed_event.payload = payload;
        return Ok(Some(MessageClaim::Accepted {
            event: claimed_event,
            interrupted: None,
        }));
    }
    let existing_event_id = row.get::<Option<String>, _>("existing_event_id");
    let existing_fingerprint = row.get::<Option<String>, _>("existing_fingerprint");
    match (existing_event_id, existing_fingerprint) {
        (Some(event_id), Some(fingerprint)) => Ok(Some(if fingerprint == request_fingerprint {
            MessageClaim::Existing { event_id }
        } else {
            MessageClaim::Conflict { event_id }
        })),
        // Retired attention and legacy/concurrent idempotency cases retain the
        // complete general-path semantics rather than guessing here.
        _ => Ok(None),
    }
}

/// Bounded PostgreSQL ingress for the two Session-ordered message modes.
///
/// The uncontended one-statement attempt first takes a transaction-scoped,
/// non-blocking advisory guard for the Session. A concurrent attempt that
/// cannot take the guard returns `None` without durable mutation; the caller
/// then starts the general transaction, locks the Session in a separate
/// statement, and invokes this command again. That separate lock statement is
/// essential under READ COMMITTED: a waiter needs a fresh statement snapshot
/// *after* its predecessor commits before choosing an interrupt target or a
/// follow-up predecessor. Once serialized, this command performs the complete
/// request/Event/Thread/Signal mutation (including interruption and batching)
/// in one round trip.
///
/// `None` is reserved for a legacy idempotency row without a fingerprint; the
/// existing repair path remains the authority for that rare compatibility
/// case and this command has made no durable mutation when it returns `None`.
struct OrderedMessageIngress<'a> {
    session_id: &'a str,
    client_message_id: &'a str,
    event: &'a Event,
    request_fingerprint: &'a str,
    dispatch_mode: MessageDispatchMode,
}

async fn claim_ordered_message_fast_path(
    store: &PostgresStore,
    connection: &mut sqlx::PgConnection,
    ingress: OrderedMessageIngress<'_>,
) -> Result<Option<MessageClaim>, StoreError> {
    let OrderedMessageIngress {
        session_id,
        client_message_id,
        event,
        request_fingerprint,
        dispatch_mode,
    } = ingress;
    debug_assert!(matches!(
        dispatch_mode,
        MessageDispatchMode::Interrupt | MessageDispatchMode::FollowUp
    ));
    let event_context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .ok_or("用户消息缺少 context_id")?;
    let event_session_id = event
        .payload
        .get("session_id")
        .and_then(JsonValue::as_str)
        .ok_or("用户消息缺少 session_id")?;
    if event_session_id != session_id {
        return Err(format!(
            "消息路由与 Session Registry 不一致：请求 Session='{}'，Event Session='{}'",
            session_id, event_session_id
        )
        .into());
    }
    let event_principal_id = event
        .payload
        .get("principal_id")
        .and_then(JsonValue::as_str)
        .ok_or("用户消息缺少 principal_id")?;
    let requested_target_id = event.payload.get("target_id").and_then(JsonValue::as_str);
    let command_now = now_text();
    let event_timestamp = event
        .timestamp
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let encounter_id = format!("principal_encounter_{}", event.id);
    let replacement_thread_id = stable_thread_id(&event.id);
    let signal_id = stable_thread_signal_id(&event.id);
    let batch_limit = i64::try_from(DEFAULT_THREAD_SIGNAL_BATCH_LIMIT)?;
    let timeline = crate::memory::session_timeline::classify(event, 0);
    let statement_started = std::time::Instant::now();
    let row = sqlx::query(
        r#"WITH
           ordered_guard AS MATERIALIZED (
             SELECT pg_try_advisory_xact_lock(
                      hashtext('morphz:ordered-ingress'),
                      hashtext($1)
                    ) AS acquired
           ),
           locked_session AS MATERIALIZED (
             SELECT session.id, session.agent_id, session.context_id, session.status,
                    session.attention_state
             FROM sessions session
             WHERE session.id = $1
               AND (SELECT acquired FROM ordered_guard)
               -- Keep the statement snapshot guard on the locked native row.
               AND pg_visible_in_snapshot(
                     (session.xmin::text)::xid8,
                     pg_current_snapshot()
                   )
             FOR UPDATE SKIP LOCKED
           ),
           authority AS MATERIALIZED (
             SELECT session.agent_id, session.context_id, session.status,
                    session.attention_state,
                    EXISTS(
                      SELECT 1 FROM session_principal_bindings binding
                      WHERE binding.session_id = session.id
                        AND binding.principal_id = $7
                        AND binding.unbound_at IS NULL
                      FOR SHARE
                    ) AS principal_is_bound
             FROM locked_session session
           ),
           request_insert AS (
             INSERT INTO session_message_requests
               (session_id, client_message_id, event_id, request_fingerprint, created_at)
             SELECT $1, $2, $3, $4, $5
             FROM authority
             WHERE authority.context_id = $6
               AND authority.status <> 'archived'
               AND authority.attention_state <> 'retired'
               AND authority.principal_is_bound
             ON CONFLICT(session_id, client_message_id) DO NOTHING
             RETURNING event_id, request_fingerprint
           ),
           predecessor AS MATERIALIZED (
             SELECT request.event_id, thread.id AS thread_id,
                    thread.generation AS thread_generation
             FROM request_insert accepted
             JOIN session_message_requests request
               ON request.lane_id IS NULL AND request.session_id = $1 AND request.event_id != $3
             JOIN thread_signals signal ON signal.event_id = request.event_id
             JOIN threads thread
               ON thread.id = signal.thread_id
              AND thread.generation = signal.thread_generation
              AND thread.session_id = request.session_id
             WHERE thread.kind IN ('dialogue_turn', 'execution')
             ORDER BY request.created_at DESC, request.event_id DESC
             LIMIT 1
           ),
           thinking_candidate AS MATERIALIZED (
             SELECT activation.id AS activation_id,
                    activation.root_turn_id AS root_turn_id,
                    thread.id AS thread_id,
                    thread.generation AS thread_generation
             FROM predecessor
             JOIN thread_signals signal ON signal.event_id = predecessor.event_id
             JOIN threads thread
               ON thread.id = signal.thread_id
              AND thread.generation = signal.thread_generation
             JOIN events authority ON authority.id = thread.root_turn_id
              AND (authority.payload -> 'request_write_roots') IS NULL
             JOIN thread_activations activation
               ON activation.root_turn_id = thread.root_turn_id
              AND activation.generation = thread.generation
             WHERE $17 = 'interrupt'
               AND activation.session_id = $1
               AND (
                 activation.status = 'running'
                 OR (activation.status = 'queued' AND activation.parent_activation_id IS NOT NULL)
                 OR (activation.status = 'completed' AND EXISTS (
                   SELECT 1 FROM thread_signals receipt
                   WHERE receipt.thread_id = thread.id
                     AND receipt.thread_generation = thread.generation
                     AND receipt.parent_activation_id = activation.id
                     AND receipt.kind = 'chat/tool_output'
                     AND receipt.status = 'pending'
                 ))
               )
               AND activation.dialogue_lane_released_at IS NULL
               AND thread.kind = 'dialogue_turn'
               AND thread.status = 'open'
               AND thread.control_state = 'active'
               AND NOT EXISTS (
                 SELECT 1 FROM thread_activations released
                 WHERE released.root_turn_id = thread.root_turn_id
                   AND released.generation = thread.generation
                   AND released.dialogue_lane_released_at IS NOT NULL
               )
             ORDER BY CASE activation.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
                      activation.created_at DESC, activation.id
             LIMIT 1
             FOR UPDATE OF activation, thread, signal
           ),
           provider_wait_candidate AS MATERIALIZED (
             SELECT COALESCE(
                      (
                        SELECT current.id
                        FROM thread_activations current
                        WHERE current.root_turn_id = thread.root_turn_id
                          AND current.generation = thread.generation
                          AND current.status IN ('queued', 'running')
                          AND current.dialogue_lane_released_at IS NULL
                        ORDER BY CASE current.status WHEN 'running' THEN 0 ELSE 1 END,
                                 current.created_at DESC, current.id
                        LIMIT 1
                      ),
                      dependency.metadata_json ->> 'activation_id'
                    ) AS activation_id,
                    waiting_activation.root_turn_id AS root_turn_id,
                    thread.id AS thread_id,
                    thread.generation AS thread_generation
             FROM predecessor
             JOIN thread_signals signal ON signal.event_id = predecessor.event_id
             JOIN threads thread
               ON thread.id = signal.thread_id
              AND thread.generation = signal.thread_generation
             JOIN events authority ON authority.id = thread.root_turn_id
              AND (authority.payload -> 'request_write_roots') IS NULL
             JOIN scheduler_dependencies dependency
               ON dependency.owner_kind = 'thread'
              AND dependency.owner_id = thread.id
              AND dependency.owner_generation = thread.generation
              AND dependency.dependency_kind = 'resource'
              AND dependency.required = TRUE
              AND dependency.status IN ('pending', 'satisfied')
              AND dependency.metadata_json ->> 'source' = 'provider_wait'
             JOIN thread_activations waiting_activation
               ON waiting_activation.id = dependency.metadata_json ->> 'activation_id'
              AND waiting_activation.root_turn_id = thread.root_turn_id
              AND waiting_activation.generation = thread.generation
             WHERE $17 = 'interrupt'
               AND NOT EXISTS (SELECT 1 FROM thinking_candidate)
               AND thread.session_id = $1
               AND thread.kind = 'dialogue_turn'
               AND thread.status = 'open'
               AND thread.control_state = 'active'
               AND waiting_activation.status = 'completed'
               AND NOT EXISTS (
                 SELECT 1
                 FROM thread_activations released
                 WHERE released.root_turn_id = thread.root_turn_id
                   AND released.generation = thread.generation
                   AND released.dialogue_lane_released_at IS NOT NULL
               )
             ORDER BY CASE dependency.status WHEN 'pending' THEN 0 ELSE 1 END,
                      dependency.created_at DESC, dependency.id
             LIMIT 1
             FOR UPDATE OF dependency, thread, signal, waiting_activation
           ),
           interrupted_candidate AS MATERIALIZED (
             SELECT * FROM thinking_candidate
             UNION ALL
             SELECT * FROM provider_wait_candidate
           ),
           queued_candidate AS MATERIALIZED (
             SELECT activation.id AS activation_id,
                    thread.id AS thread_id,
                    thread.generation AS thread_generation
             FROM request_insert accepted
             JOIN thread_activations activation
               ON activation.session_id = $1
              AND activation.status = 'queued'
              AND activation.trigger_kind = 'chat/user_message'
             JOIN threads thread
               ON thread.root_turn_id = activation.root_turn_id
              AND thread.generation = activation.generation
             LEFT JOIN events root_event ON root_event.id = thread.root_turn_id
             WHERE $17 = 'interrupt'
               AND $11 = 'user_message'
               AND NOT EXISTS (SELECT 1 FROM interrupted_candidate)
               AND root_event.type = 'user_message'
               AND root_event.topic = 'chat/user_message'
             AND (root_event.payload -> 'request_write_roots') IS NULL
               AND thread.kind = 'dialogue_turn'
               AND thread.status = 'open'
               AND thread.control_state = 'active'
               AND COALESCE(root_event.payload ->> 'dispatch_mode', 'interrupt') = 'interrupt'
               AND (
                 SELECT COUNT(*) FROM activation_signals links
                 WHERE links.activation_id = activation.id
               ) < $18
               AND activation.initiating_principal_id IS NOT DISTINCT FROM $7
               AND ($15 IS NULL OR thread.target_id IS NULL OR thread.target_id = $15)
               AND (root_event.payload ->> 'model_alias') IS NOT DISTINCT FROM ($13::jsonb ->> 'model_alias')
               AND (root_event.payload ->> 'reasoning_effort') IS NOT DISTINCT FROM ($13::jsonb ->> 'reasoning_effort')
               AND thread.response_annotations = COALESCE($13::jsonb ->> 'response_annotations', 'off')
             ORDER BY activation.trigger_sequence, activation.id
             LIMIT 1
             FOR UPDATE OF activation, thread
           ),
           pending_candidate AS MATERIALIZED (
             SELECT thread.id AS thread_id,
                    thread.generation AS thread_generation
             FROM request_insert accepted
             JOIN threads thread ON thread.session_id = $1
             LEFT JOIN events root_event ON root_event.id = thread.root_turn_id
             WHERE $17 = 'interrupt'
               AND $11 = 'user_message'
               AND NOT EXISTS (SELECT 1 FROM interrupted_candidate)
               AND NOT EXISTS (SELECT 1 FROM queued_candidate)
               AND thread.kind = 'dialogue_turn'
               AND thread.status = 'open'
               AND thread.control_state = 'active'
               AND root_event.type = 'user_message'
               AND root_event.topic = 'chat/user_message'
             AND (root_event.payload -> 'request_write_roots') IS NULL
               AND COALESCE(root_event.payload ->> 'dispatch_mode', 'interrupt') = 'interrupt'
               AND thread.initiating_principal_id IS NOT DISTINCT FROM $7
               AND ($15 IS NULL OR thread.target_id IS NULL OR thread.target_id = $15)
               AND (root_event.payload ->> 'model_alias') IS NOT DISTINCT FROM ($13::jsonb ->> 'model_alias')
               AND (root_event.payload ->> 'reasoning_effort') IS NOT DISTINCT FROM ($13::jsonb ->> 'reasoning_effort')
               AND thread.response_annotations = COALESCE($13::jsonb ->> 'response_annotations', 'off')
               AND NOT EXISTS (
                 SELECT 1 FROM thread_activations activation
                 WHERE activation.root_turn_id = thread.root_turn_id
                   AND activation.generation = thread.generation
                   AND activation.status IN ('queued', 'running')
               )
               AND EXISTS (
                 SELECT 1 FROM thread_signals signal
                 WHERE signal.thread_id = thread.id
                   AND signal.thread_generation = thread.generation
                   AND signal.status = 'pending'
               )
               AND (
                 SELECT COUNT(*) FROM thread_signals signal
                 WHERE signal.thread_id = thread.id
                   AND signal.thread_generation = thread.generation
                   AND signal.status = 'pending'
               ) < $18
             ORDER BY (
               SELECT MIN(signal.sequence) FROM thread_signals signal
               WHERE signal.thread_id = thread.id
                 AND signal.thread_generation = thread.generation
                 AND signal.status = 'pending'
             ), thread.id
             LIMIT 1
             FOR UPDATE OF thread
           ),
           first_encounter AS (
             INSERT INTO principal_context_encounters
               (context_id, principal_id, encounter_id, first_event_id,
                first_session_id, first_seen_at)
             SELECT $6, $7, $8, $3, $1, $9
             FROM request_insert
             ON CONFLICT(context_id, principal_id) DO NOTHING
             RETURNING encounter_id
           ),
           event_insert AS (
             INSERT INTO events
               (id, timestamp, actor, type, topic, context_id, session_id,
                thread_id, activation_id, root_turn_id, objective_id, payload)
             SELECT $3, $9, $10, $11, $12, $6, $1,
                    $19, $20, $21, $22,
                    $13::jsonb
                    || CASE
                         WHEN $17 = 'follow_up'
                          AND EXISTS (SELECT 1 FROM predecessor)
                         THEN jsonb_build_object(
                           'after_thread_id', (SELECT thread_id FROM predecessor)
                         )
                         ELSE '{}'::jsonb
                       END
                    || COALESCE(
                      (SELECT jsonb_build_object(
                         'principal_first_seen_in_context', true,
                         'principal_encounter_id', encounter_id
                       ) FROM first_encounter),
                      '{}'::jsonb
                    )
             FROM request_insert
             RETURNING sequence, payload
           ),
           timeline_insert AS (
             INSERT INTO session_message_timeline
               (session_id, entry_id, source_event_id, source_sequence,
                root_turn_id, attempt_id, visible_at_micros,
                output_visible_at_micros, display_kind, is_final)
             SELECT $1, $23, $3, event_insert.sequence, $24, $25, $26,
                    NULL, 'input', TRUE
             FROM event_insert
             WHERE $23::text IS NOT NULL
             ON CONFLICT(session_id, entry_id) DO NOTHING
             RETURNING entry_id
           ),
           cancelled_activations AS (
             UPDATE thread_activations activation
             SET revision = activation.revision + 1,
                 status = 'cancelled', claimed_by = NULL,
                 lease_expires_at = NULL, updated_at = $5
             FROM interrupted_candidate interrupted
             WHERE activation.root_turn_id = interrupted.root_turn_id
               AND activation.generation = interrupted.thread_generation
               AND activation.status IN ('queued', 'running')
               AND activation.dialogue_lane_released_at IS NULL
             RETURNING activation.id
           ),
           cancelled_dependencies AS (
             UPDATE scheduler_dependencies dependency
             SET status = 'cancelled', updated_at = $5
             FROM interrupted_candidate interrupted
             WHERE dependency.owner_kind = 'thread'
               AND dependency.owner_id = interrupted.thread_id
               AND dependency.owner_generation = interrupted.thread_generation
               AND dependency.status = 'pending'
               AND (SELECT COUNT(*) FROM cancelled_activations) >= 0
             RETURNING dependency.id
           ),
           cancelled_thread AS (
             UPDATE threads thread
             SET revision = thread.revision + 1,
                 status = 'cancelled', updated_at = $5
             FROM interrupted_candidate interrupted
             WHERE thread.id = interrupted.thread_id
               AND thread.generation = interrupted.thread_generation
               AND thread.kind = 'dialogue_turn'
               AND thread.status = 'open'
               AND (SELECT COUNT(*) FROM cancelled_dependencies) >= 0
               AND (SELECT COUNT(*) FROM cancelled_activations) >= 0
             RETURNING thread.id
           ),
           deleted_activation_links AS (
             DELETE FROM activation_signals link
             USING interrupted_candidate interrupted
             WHERE link.signal_id IN (
               SELECT signal.id FROM thread_signals signal
               WHERE signal.thread_id = interrupted.thread_id
                 AND signal.thread_generation = interrupted.thread_generation
                 AND signal.kind = 'chat/user_message'
             )
               AND (SELECT COUNT(*) FROM cancelled_thread) >= 0
             RETURNING link.signal_id
           ),
           thread_insert AS (
             INSERT INTO threads
               (id, revision, generation, agent_id, context_id, session_id,
                initiating_principal_id, root_turn_id, kind, status, control_state,
                executor_kind, target_id, lifetime, supervisor_kind, supervisor_id,
                supervision_generation, completion_contract_json, delivery_status,
                created_at, updated_at, model_alias, reasoning_effort, response_annotations)
             SELECT $14, 1, 1, authority.agent_id, $6, $1, $7, $3,
                    'dialogue_turn', 'open', 'active', 'self', $15,
                    'durable', 'runtime', 'dialogue-router', 1, '{}'::jsonb,
                    'none', $5, $5,
                    event_insert.payload ->> 'model_alias',
                    event_insert.payload ->> 'reasoning_effort',
                    COALESCE(event_insert.payload ->> 'response_annotations', 'off')
             FROM event_insert CROSS JOIN authority
             WHERE EXISTS (SELECT 1 FROM interrupted_candidate)
                OR (
                  NOT EXISTS (SELECT 1 FROM queued_candidate)
                  AND NOT EXISTS (SELECT 1 FROM pending_candidate)
                )
             RETURNING id, generation
           ),
           moved_signals AS (
             UPDATE thread_signals signal
             SET thread_id = $14, thread_generation = 1, status = 'pending',
                 claimed_at = NULL, acknowledged_at = NULL,
                 parent_activation_id = NULL
             FROM interrupted_candidate interrupted
             WHERE signal.thread_id = interrupted.thread_id
               AND signal.thread_generation = interrupted.thread_generation
               AND signal.kind = 'chat/user_message'
               AND signal.status IN ('claimed', 'acknowledged')
               AND EXISTS (SELECT 1 FROM thread_insert)
               AND (SELECT COUNT(*) FROM deleted_activation_links) >= 0
             RETURNING signal.id
           ),
           route AS MATERIALIZED (
             SELECT COALESCE(
                      (SELECT thread_id FROM queued_candidate),
                      (SELECT thread_id FROM pending_candidate),
                      $14
                    ) AS thread_id,
                    COALESCE(
                      (SELECT thread_generation FROM queued_candidate),
                      (SELECT thread_generation FROM pending_candidate),
                      1
                    ) AS thread_generation,
                    (SELECT activation_id FROM queued_candidate) AS activation_id,
                    CASE
                      WHEN EXISTS (SELECT 1 FROM queued_candidate)
                        OR EXISTS (SELECT 1 FROM pending_candidate)
                      THEN FALSE ELSE TRUE
                    END AS inserted_thread
             FROM event_insert
             WHERE EXISTS (SELECT 1 FROM queued_candidate)
                OR EXISTS (SELECT 1 FROM pending_candidate)
                OR EXISTS (SELECT 1 FROM thread_insert)
           ),
           target_update AS (
             UPDATE threads thread
             SET target_id = $15, revision = thread.revision + 1, updated_at = $5
             FROM route
             WHERE NOT route.inserted_thread
               AND $15 IS NOT NULL
               AND thread.id = route.thread_id
               AND thread.target_id IS NULL
             RETURNING thread.id
           ),
           signal_insert AS (
             INSERT INTO thread_signals
               (id, thread_id, thread_generation, event_id, principal_id,
                sequence, kind, parent_activation_id, status, created_at, claimed_at)
             SELECT $16, route.thread_id, route.thread_generation, $3, $7,
                    event_insert.sequence, $12, NULL,
                    CASE WHEN route.activation_id IS NULL THEN 'pending' ELSE 'claimed' END,
                    $5,
                    CASE WHEN route.activation_id IS NULL THEN NULL ELSE $5 END
             FROM event_insert CROSS JOIN route
             WHERE (SELECT COUNT(*) FROM target_update) >= 0
               AND (SELECT COUNT(*) FROM moved_signals) >= 0
             RETURNING id
           ),
           activation_link_insert AS (
             INSERT INTO activation_signals (activation_id, signal_id, ordinal)
             SELECT route.activation_id, signal_insert.id,
                    COALESCE((
                      SELECT MAX(link.ordinal) FROM activation_signals link
                      WHERE link.activation_id = route.activation_id
                    ), -1) + 1
             FROM route CROSS JOIN signal_insert
             WHERE route.activation_id IS NOT NULL
             RETURNING signal_id
           ),
           recall_insert AS (
             INSERT INTO recall_projection_outbox
               (context_id, document_kind, document_id, generation, document_json,
                status, attempts, available_at, created_at, updated_at)
             SELECT $6, 'event', $3, 1, jsonb_build_object('retired', false),
                    'pending', 0, $5, $5, $5
             FROM signal_insert
             ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
               generation = recall_projection_outbox.generation + 1,
               document_json = EXCLUDED.document_json,
               status = 'pending', attempts = 0,
               available_at = EXCLUDED.available_at,
               claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
               updated_at = EXCLUDED.updated_at
             RETURNING document_id
           ),
           projection_insert AS (
             INSERT INTO session_projections
               (event_id, context_id, session_id, event_sequence)
             SELECT $3, $6, $1, event_insert.sequence
             FROM event_insert CROSS JOIN signal_insert
             ON CONFLICT(event_id) DO NOTHING
             RETURNING event_id
           ),
           session_touch AS (
             UPDATE sessions session
             SET updated_at = $9, last_activity_at = $9
             FROM signal_insert
             WHERE session.id = $1
               AND (SELECT COUNT(*) FROM activation_link_insert) >= 0
               AND (SELECT COUNT(*) FROM recall_insert) >= 0
               AND (SELECT COUNT(*) FROM projection_insert) >= 0
               AND (SELECT COUNT(*) FROM timeline_insert) >= 0
             RETURNING session.id
           )
           SELECT (SELECT context_id FROM authority) AS authority_context_id,
                  (SELECT status FROM authority) AS authority_status,
                  (SELECT attention_state FROM authority) AS authority_attention_state,
                  (SELECT principal_is_bound FROM authority) AS authority_principal_is_bound,
                  EXISTS(SELECT 1 FROM signal_insert) AS accepted,
                  (SELECT payload FROM event_insert) AS accepted_payload,
                  COALESCE(
                    (SELECT event_id FROM request_insert),
                    (SELECT request.event_id FROM session_message_requests request
                     WHERE request.session_id = $1 AND request.client_message_id = $2)
                  ) AS existing_event_id,
                  COALESCE(
                    (SELECT request_fingerprint FROM request_insert),
                    (SELECT request.request_fingerprint FROM session_message_requests request
                     WHERE request.session_id = $1 AND request.client_message_id = $2)
                  ) AS existing_fingerprint,
                  (SELECT activation_id FROM interrupted_candidate) AS interrupted_activation_id,
                  (SELECT root_turn_id FROM interrupted_candidate) AS interrupted_root_turn_id,
                  (SELECT thread_id FROM interrupted_candidate) AS interrupted_thread_id,
                  (SELECT COUNT(*) FROM cancelled_thread) AS cancelled_thread_count,
                  (SELECT COUNT(*) FROM session_touch) AS touched_session_count"#,
    )
    .bind(session_id)
    .bind(client_message_id)
    .bind(&event.id)
    .bind(request_fingerprint)
    .bind(&command_now)
    .bind(event_context_id)
    .bind(event_principal_id)
    .bind(&encounter_id)
    .bind(&event_timestamp)
    .bind(&event.actor)
    .bind(&event.event_type)
    .bind(&event.topic)
    .bind(JsonValue::Object(event.payload.clone()))
    .bind(&replacement_thread_id)
    .bind(requested_target_id)
    .bind(&signal_id)
    .bind(dispatch_mode.as_str())
    .bind(batch_limit)
    .bind(crate::memory::causal_payload_string(event, "thread_id"))
    .bind(crate::memory::causal_payload_string(event, "activation_id"))
    .bind(crate::memory::causal_payload_string(event, "root_turn_id"))
    .bind(crate::memory::causal_payload_string(event, "objective_id"))
    .bind(timeline.as_ref().map(|entry| entry.entry_id.as_str()))
    .bind(timeline.as_ref().map(|entry| entry.root_turn_id.as_str()))
    .bind(timeline.as_ref().and_then(|entry| entry.attempt_id.as_deref()))
    .bind(timeline.as_ref().map(|entry| entry.visible_at_micros))
    .fetch_one(&mut *connection)
    .await;
    store.observability.record_storage_statement(
        "postgres",
        "claim_message_ordered",
        statement_started.elapsed(),
        if row.is_ok() { "ok" } else { "error" },
    );
    let row = row?;

    let Some(authority_context_id) = row.get::<Option<String>, _>("authority_context_id") else {
        // A concurrent ordered ingress owns the Session row, or the Session
        // does not exist. The general transactional path waits for the lock
        // and distinguishes those cases from a fresh READ COMMITTED snapshot.
        return Ok(None);
    };
    if event_context_id != authority_context_id {
        return Err(format!(
            "消息路由与 Session Registry 不一致：请求 Session='{}'，Event Context='{}'，Registry Context='{}'",
            session_id, event_context_id, authority_context_id
        )
        .into());
    }
    if row.get::<Option<String>, _>("authority_status").as_deref() == Some("archived") {
        return Ok(Some(MessageClaim::InactiveSession));
    }
    if row
        .get::<Option<bool>, _>("authority_principal_is_bound")
        .is_some_and(|bound| !bound)
    {
        return Ok(Some(MessageClaim::ForbiddenPrincipal {
            principal_id: event_principal_id.to_string(),
        }));
    }
    if row
        .get::<Option<String>, _>("authority_attention_state")
        .as_deref()
        == Some("retired")
    {
        return Ok(None);
    }

    if row.get::<bool, _>("accepted") {
        let cancelled_thread_count = row.get::<i64, _>("cancelled_thread_count");
        let interrupted_activation_id = row.get::<Option<String>, _>("interrupted_activation_id");
        let interrupted_root_turn_id = row.get::<Option<String>, _>("interrupted_root_turn_id");
        let interrupted_thread_id = row.get::<Option<String>, _>("interrupted_thread_id");
        if interrupted_thread_id.is_some() && cancelled_thread_count != 1 {
            return Err("DialogueTurn terminated while being interrupted".into());
        }
        let payload = row
            .get::<Option<JsonValue>, _>("accepted_payload")
            .and_then(|payload| payload.as_object().cloned())
            .ok_or("PostgreSQL ordered message ingress did not return Event payload")?;
        let mut claimed_event = event.clone();
        claimed_event.payload = payload;
        let interrupted = match (
            interrupted_activation_id,
            interrupted_root_turn_id,
            interrupted_thread_id,
        ) {
            (Some(activation_id), Some(root_turn_id), Some(thread_id)) => {
                Some(InterruptedDialogueTurn {
                    reply_event_id: None,
                    activation_id: Some(activation_id),
                    root_turn_id,
                    thread_id,
                })
            }
            (None, None, None) => None,
            _ => {
                return Err("PostgreSQL ordered ingress returned a partial interrupt result".into())
            }
        };
        return Ok(Some(MessageClaim::Accepted {
            event: claimed_event,
            interrupted,
        }));
    }
    let existing_event_id = row.get::<Option<String>, _>("existing_event_id");
    let existing_fingerprint = row.get::<Option<String>, _>("existing_fingerprint");
    match (existing_event_id, existing_fingerprint) {
        (Some(event_id), Some(fingerprint)) => Ok(Some(if fingerprint == request_fingerprint {
            MessageClaim::Existing { event_id }
        } else {
            MessageClaim::Conflict { event_id }
        })),
        _ => Ok(None),
    }
}

#[async_trait::async_trait]
impl DeliveryIngressStore for PostgresStore {
    async fn commit_io_output(
        &self,
        event: &Event,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let field = |name| {
            event
                .payload
                .get(name)
                .and_then(JsonValue::as_str)
                .ok_or("Typed output route is incomplete")
        };
        let session = field("session_id")?;
        let principal = field("principal_id")?;
        let thread = field("thread_id")?;
        let activation = field("activation_id")?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE threads SET revision=revision WHERE id=$1")
            .bind(thread)
            .execute(&mut *tx)
            .await?;
        // Hold the authorization rows until commit: revocation and archive
        // cannot race between this check and the durable output append.
        let authorized: Option<i32> = sqlx::query_scalar("SELECT 1 FROM session_principal_bindings b JOIN sessions s ON s.id=b.session_id WHERE b.session_id=$1 AND b.principal_id=$2 AND b.unbound_at IS NULL AND s.status <> 'archived' FOR SHARE OF b, s").bind(session).bind(principal).fetch_optional(&mut *tx).await?;
        if authorized.is_none() {
            return Err("Principal no longer has access to this Session".into());
        }
        let previous: Option<JsonValue> =
            sqlx::query_scalar("SELECT payload FROM events WHERE id=$1")
                .bind(&event.id)
                .fetch_optional(&mut *tx)
                .await?;
        if let Some(previous) = previous {
            for key in ["session_id", "principal_id", "root_turn_id", "io_message"] {
                if previous.get(key) != event.payload.get(key) {
                    return Err(
                        "idempotency_conflict: delivery_id already identifies different content"
                            .into(),
                    );
                }
            }
            tx.commit().await?;
            return Ok(false);
        }
        let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM threads t JOIN thread_activations a ON a.root_turn_id=t.root_turn_id AND a.generation=t.generation WHERE t.id=$1 AND t.session_id=$2 AND a.id=$3 AND t.status='open' AND t.control_state='active' AND a.status='running' AND NOT EXISTS(SELECT 1 FROM thread_outcomes o WHERE o.root_turn_id=t.root_turn_id))").bind(thread).bind(session).bind(activation).fetch_one(&mut *tx).await?;
        if !active {
            return Err("delivery_aborted: activation is cancelled, terminal or superseded".into());
        }
        append_event_in_tx(&mut tx, event).await?;
        tx.commit().await?;
        Ok(true)
    }
    async fn message_event_id(
        &self,
        session_id: &str,
        client_message_id: &str,
    ) -> Result<Option<String>, StoreError> {
        Ok(sqlx::query_scalar("SELECT event_id FROM session_message_requests WHERE session_id = $1 AND client_message_id = $2")
            .bind(session_id).bind(client_message_id).fetch_optional(&self.pool).await?)
    }

    async fn commit_thread_delivery(
        &self,
        thread_ids: &[String],
        event: &Event,
    ) -> Result<bool, StoreError> {
        if thread_ids.is_empty() {
            return Err("Thread delivery 至少覆盖一个 thread_id".into());
        }
        let session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Thread delivery Event 缺少 session_id")?;
        let now = now_text();
        let mut tx = self.pool.begin().await?;
        for thread_id in thread_ids {
            let result = sqlx::query(
                r#"UPDATE threads SET revision = revision + 1,
                   delivery_status = 'delivered', delivery_event_id = $1,
                   updated_at = $2
                   WHERE id = $3 AND session_id = $4
                     AND delivery_status IN ('pending', 'deferred')"#,
            )
            .bind(&event.id)
            .bind(&now)
            .bind(thread_id)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
            if result.rows_affected() != 1 {
                tx.rollback().await?;
                return Ok(false);
            }
        }
        append_event_in_tx(&mut tx, event).await?;
        tx.commit().await?;
        Ok(true)
    }

    async fn claim_message(
        &self,
        session_id: &str,
        client_message_id: &str,
        event: &Event,
        dispatch_mode: MessageDispatchMode,
    ) -> Result<MessageClaim, StoreError> {
        let mut routed_event = event.clone();
        routed_event
            .payload
            .insert("dispatch_mode".to_string(), json!(dispatch_mode.as_str()));
        let event = &routed_event;
        let event_session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("用户消息缺少 session_id")?;
        let event_context_id = event
            .payload
            .get("context_id")
            .and_then(JsonValue::as_str)
            .ok_or("用户消息缺少 context_id")?;
        let event_principal_id = event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str)
            .ok_or("用户消息缺少 principal_id")?;
        let request_fingerprint = message_request_fingerprint(&event.payload)?;
        let has_references = event
            .payload
            .get("references")
            .and_then(JsonValue::as_array)
            .is_some_and(|references| !references.is_empty());
        let referenced_session_ids = event
            .payload
            .get("references")
            .and_then(JsonValue::as_array)
            .map(|references| {
                references
                    .iter()
                    .filter_map(|reference| {
                        reference
                            .get("session_id")
                            .and_then(JsonValue::as_str)
                            .map(str::to_string)
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        // A version requires the post-lock read snapshot, never a pre-lock CTE.
        let capture = crate::memory::version_capture::active();
        if !capture
            && dispatch_mode == MessageDispatchMode::Parallel
            && !event
                .payload
                .contains_key(crate::permission::write_roots::KEY)
            && !event.payload.contains_key("lane")
            && !event.payload.contains_key("input_destination")
            && !has_references
            && crate::event::is_input_event(event)
            && event.topic == "chat/user_message"
        {
            if let Some(claim) = claim_parallel_message_fast_path(
                self,
                session_id,
                client_message_id,
                event,
                &request_fingerprint,
            )
            .await?
            {
                return Ok(claim);
            }
        }
        // Both ordered fast-path entry points use Session-wide predecessor
        // semantics. An exact client handle must stay in the scoped transaction.
        let mut connection = self.acquire_observed("claim_message").await?;
        // A single mutation CTE cannot consult live output after choosing its
        // predecessor. Only a potentially streaming Interrupt needs the exact
        // locked check; another turn in this Session need not block it.
        let ordered_fast_path = !capture
            && crate::session_io::interruption::handle(event).is_none()
            && !(dispatch_mode == MessageDispatchMode::Interrupt
                && crate::session_io::interruption::has_public_text(session_id, None))
            && !event
                .payload
                .contains_key(crate::permission::write_roots::KEY)
            && !has_references
            && !event.payload.contains_key("lane")
            && !event.payload.contains_key("input_destination")
            && crate::event::is_input_event(event)
            && event.topic == "chat/user_message"
            && matches!(
                dispatch_mode,
                MessageDispatchMode::Interrupt | MessageDispatchMode::FollowUp
            );
        if ordered_fast_path {
            if let Some(claim) = claim_ordered_message_fast_path(
                self,
                &mut connection,
                OrderedMessageIngress {
                    session_id,
                    client_message_id,
                    event,
                    request_fingerprint: &request_fingerprint,
                    dispatch_mode,
                },
            )
            .await?
            {
                return Ok(claim);
            }
        }
        let begin_started = std::time::Instant::now();
        let tx = connection.begin().await;
        self.observability.record_storage_statement(
            "postgres",
            "claim_message_begin",
            begin_started.elapsed(),
            if tx.is_ok() { "ok" } else { "error" },
        );
        let mut tx = tx?;
        let mut locked_references = HashMap::new();
        if !referenced_session_ids.is_empty() {
            // Lock the source and every referenced Session in one stable order.
            // This preserves the authorization snapshot without introducing an
            // A -> B / B -> A lock-order deadlock between concurrent messages.
            let mut session_ids = referenced_session_ids.clone();
            session_ids.push(session_id.to_string());
            session_ids.sort();
            session_ids.dedup();
            for row in sqlx::query(
                r#"WITH locked_sessions AS MATERIALIZED (
                     SELECT id, agent_id, context_id, status
                     FROM sessions WHERE id = ANY($1) ORDER BY id FOR UPDATE
                   )
                   SELECT session.id, session.agent_id, session.context_id, session.status,
                          EXISTS(
                            SELECT 1 FROM session_principal_bindings binding
                            WHERE binding.session_id = session.id
                              AND binding.principal_id = $2
                              AND binding.unbound_at IS NULL
                            FOR SHARE
                          ) AS principal_is_bound
                   FROM locked_sessions session ORDER BY session.id"#,
            )
            .bind(&session_ids)
            .bind(event_principal_id)
            .fetch_all(&mut *tx)
            .await?
            {
                locked_references.insert(
                    row.get::<String, _>("id"),
                    (
                        row.get::<String, _>("agent_id"),
                        row.get::<String, _>("context_id"),
                        row.get::<String, _>("status"),
                        row.get::<bool, _>("principal_is_bound"),
                    ),
                );
            }
        }
        let authority_started = std::time::Instant::now();
        let session = sqlx::query(if referenced_session_ids.is_empty() {
            // Lock the Session before evaluating the binding subquery. A
            // projection-level FOR SHARE can otherwise run before FOR UPDATE,
            // invert the ingress lock order and deadlock concurrent retries.
            r#"WITH locked_session AS MATERIALIZED (
                 SELECT id, agent_id, context_id, status, attention_state, attention_revision
                 FROM sessions WHERE id = $1 FOR UPDATE
               )
               SELECT session.agent_id, session.context_id, session.status,
                      session.attention_state, session.attention_revision,
                      EXISTS(
                        SELECT 1 FROM session_principal_bindings binding
                        WHERE binding.session_id = session.id
                          AND binding.principal_id = $2
                          AND binding.unbound_at IS NULL
                        FOR SHARE
                      ) AS principal_is_bound
               FROM locked_session session"#
        } else {
            r#"SELECT session.agent_id, session.context_id, session.status,
                      session.attention_state, session.attention_revision,
                      EXISTS(
                        SELECT 1 FROM session_principal_bindings binding
                        WHERE binding.session_id = session.id
                          AND binding.principal_id = $2
                          AND binding.unbound_at IS NULL
                        FOR SHARE
                      ) AS principal_is_bound
               FROM sessions session WHERE session.id = $1"#
        })
        .bind(session_id)
        .bind(event_principal_id)
        .fetch_optional(&mut *tx)
        .await;
        self.observability.record_storage_statement(
            "postgres",
            "claim_message_authority",
            authority_started.elapsed(),
            if session.is_ok() { "ok" } else { "error" },
        );
        let session = session?.ok_or_else(|| format!("Session '{session_id}' 不存在"))?;
        let registry_context_id: String = session.get("context_id");
        if event_session_id != session_id || event_context_id != registry_context_id {
            return Err(format!(
                "消息路由与 Session Registry 不一致：请求 Session='{}'，Event Session='{}'，Event Context='{}'，Registry Context='{}'",
                session_id, event_session_id, event_context_id, registry_context_id
            )
            .into());
        }
        if session.get::<String, _>("status") == "archived" {
            tx.commit().await?;
            return Ok(MessageClaim::InactiveSession);
        }
        let principal_is_bound = session.get::<bool, _>("principal_is_bound");
        if !principal_is_bound {
            tx.commit().await?;
            return Ok(MessageClaim::ForbiddenPrincipal {
                principal_id: event_principal_id.to_string(),
            });
        }

        if ordered_fast_path && session.get::<String, _>("attention_state") != "retired" {
            if let Some(claim) = claim_ordered_message_fast_path(
                self,
                &mut tx,
                OrderedMessageIngress {
                    session_id,
                    client_message_id,
                    event,
                    request_fingerprint: &request_fingerprint,
                    dispatch_mode,
                },
            )
            .await?
            {
                tx.commit().await?;
                return Ok(claim);
            }
        }

        if capture {
            crate::memory::version_capture::pg(&mut tx, session_id, event_principal_id).await?;
        }
        let inserted = sqlx::query(
            r#"INSERT INTO session_message_requests
               (session_id, client_message_id, event_id, request_fingerprint, created_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT(session_id, client_message_id) DO NOTHING"#,
        )
        .bind(session_id)
        .bind(client_message_id)
        .bind(&event.id)
        .bind(&request_fingerprint)
        .bind(now_text())
        .execute(&mut *tx)
        .await?;
        if inserted.rows_affected() == 0 {
            let existing = sqlx::query(
                r#"SELECT event_id, request_fingerprint FROM session_message_requests
                   WHERE session_id = $1 AND client_message_id = $2"#,
            )
            .bind(session_id)
            .bind(client_message_id)
            .fetch_one(&mut *tx)
            .await?;
            let existing_event_id = existing.get::<String, _>("event_id");
            let existing_fingerprint =
                match existing.get::<Option<String>, _>("request_fingerprint") {
                    Some(fingerprint) => fingerprint,
                    None => {
                        let payload = sqlx::query_scalar::<_, JsonValue>(
                            "SELECT payload FROM events WHERE id = $1",
                        )
                        .bind(&existing_event_id)
                        .fetch_optional(&mut *tx)
                        .await?
                        .ok_or_else(|| {
                            format!("消息幂等记录引用了不存在的 Event '{}'", existing_event_id)
                        })?;
                        let payload = payload
                            .as_object()
                            .ok_or("用户消息 Event payload 不是对象")?;
                        let fingerprint = message_request_fingerprint(payload)?;
                        sqlx::query(
                            r#"UPDATE session_message_requests SET request_fingerprint = $1
                           WHERE session_id = $2 AND client_message_id = $3
                             AND request_fingerprint IS NULL"#,
                        )
                        .bind(&fingerprint)
                        .bind(session_id)
                        .bind(client_message_id)
                        .execute(&mut *tx)
                        .await?;
                        fingerprint
                    }
                };
            tx.commit().await?;
            return Ok(if existing_fingerprint == request_fingerprint {
                MessageClaim::Existing {
                    event_id: existing_event_id,
                }
            } else {
                MessageClaim::Conflict {
                    event_id: existing_event_id,
                }
            });
        }

        if let Some(references) = event
            .payload
            .get("references")
            .and_then(JsonValue::as_array)
        {
            let source_agent_id = session.get::<String, _>("agent_id");
            for reference in references {
                if reference.get("kind").and_then(JsonValue::as_str) != Some("session") {
                    tx.rollback().await?;
                    return Ok(MessageClaim::InvalidReference {
                        message: "用户消息包含不支持的引用类型".to_string(),
                    });
                }
                let Some(referenced_session_id) =
                    reference.get("session_id").and_then(JsonValue::as_str)
                else {
                    tx.rollback().await?;
                    return Ok(MessageClaim::InvalidReference {
                        message: "Session 引用缺少 session_id".to_string(),
                    });
                };
                let Some((
                    referenced_agent_id,
                    referenced_context_id,
                    referenced_status,
                    principal_is_bound,
                )) = locked_references.get(referenced_session_id)
                else {
                    tx.rollback().await?;
                    return Ok(MessageClaim::InvalidReference {
                        message: format!("引用的 Session '{referenced_session_id}' 不存在"),
                    });
                };
                if reference.get("agent_id").and_then(JsonValue::as_str)
                    != Some(referenced_agent_id.as_str())
                    || reference.get("context_id").and_then(JsonValue::as_str)
                        != Some(referenced_context_id.as_str())
                {
                    tx.rollback().await?;
                    return Ok(MessageClaim::InvalidReference {
                        message: format!("Session 引用 '{referenced_session_id}' 的权威路由已改变"),
                    });
                }
                if referenced_agent_id != &source_agent_id {
                    tx.rollback().await?;
                    return Ok(MessageClaim::ForbiddenReference {
                        session_id: referenced_session_id.to_string(),
                        principal_id: event_principal_id.to_string(),
                    });
                }
                if referenced_status == "archived" {
                    tx.rollback().await?;
                    return Ok(MessageClaim::InactiveReference {
                        session_id: referenced_session_id.to_string(),
                    });
                }
                if !*principal_is_bound {
                    tx.rollback().await?;
                    return Ok(MessageClaim::ForbiddenReference {
                        session_id: referenced_session_id.to_string(),
                        principal_id: event_principal_id.to_string(),
                    });
                }
            }
        }

        let input_destination = crate::steering::destination(event)?;
        let mut directed = event.clone();
        let mut prepared_user_input = None;
        let directed_thread = if let Some(destination) = input_destination.as_ref() {
            use crate::steering::InputDestination;
            let objective = match destination {
                InputDestination::Objective { objective_id, .. } => {
                    let row = sqlx::query(&format!(
                        "{} WHERE id = $1 FOR UPDATE",
                        super::OBJECTIVE_SELECT
                    ))
                    .bind(objective_id)
                    .fetch_optional(&mut *tx)
                    .await?
                    .ok_or("Input destination Objective does not exist")?;
                    Some(super::objective_from_row(&row)?)
                }
                InputDestination::UserInput { .. } => {
                    super::user_input::lock_reply_objective(
                        &mut tx,
                        &destination
                            .user_input_reply()
                            .expect("matched question destination"),
                        event_context_id,
                        event,
                    )
                    .await?;
                    None
                }
                _ => None,
            };
            let thread = if let Some(objective) = objective.as_ref() {
                let root = crate::memory::objective_primary_execution_root_id(
                    &objective.id,
                    objective.generation,
                );
                let response_annotations = if let Some(protocol) = sqlx::query_scalar::<_, String>(
                    "SELECT response_annotations FROM threads WHERE root_turn_id = $1",
                )
                .bind(&root)
                .fetch_optional(&mut *tx)
                .await?
                {
                    protocol.parse()?
                } else if let Some(payload) =
                    sqlx::query_scalar::<_, JsonValue>("SELECT payload FROM events WHERE id = $1")
                        .bind(&objective.source_event_id)
                        .fetch_optional(&mut *tx)
                        .await?
                {
                    crate::memory::response_annotations_from_payload(
                        payload
                            .as_object()
                            .ok_or("Objective source payload is not an object")?,
                    )?
                } else {
                    crate::response_annotations::Protocol::Off
                };
                let thread = super::thread::ensure_thread_in_tx(
                    &mut tx,
                    &crate::steering::objective_thread_with_annotations(
                        objective,
                        response_annotations,
                    ),
                )
                .await?;
                let row = sqlx::query("SELECT * FROM threads WHERE id = $1 FOR UPDATE")
                    .bind(&thread.id)
                    .fetch_one(&mut *tx)
                    .await?;
                super::thread::thread_from_row(&row)?
            } else {
                let thread_id = match destination {
                    InputDestination::Thread { thread_id, .. }
                    | InputDestination::UserInput { thread_id, .. } => thread_id,
                    _ => unreachable!(),
                };
                let row = sqlx::query("SELECT * FROM threads WHERE id = $1 FOR UPDATE")
                    .bind(thread_id)
                    .fetch_optional(&mut *tx)
                    .await?
                    .ok_or("Input destination Thread does not exist")?;
                super::thread::thread_from_row(&row)?
            };
            if let Some(reply) = destination.user_input_reply() {
                prepared_user_input = Some(
                    super::user_input::prepare_reply_in_tx(&mut tx, &mut directed, &reply, &thread)
                        .await?,
                );
            } else {
                if let InputDestination::Objective {
                    reply_to_request_id: Some(request_id),
                    ..
                } = destination
                {
                    if sqlx::query_scalar::<_, i32>("SELECT 1 FROM events WHERE id=$1 AND context_id=$2 AND topic='runtime/user_input_requested'")
                        .bind(request_id).bind(&thread.context_id).fetch_optional(&mut *tx).await?.is_some() {
                        return Err(crate::steering::conflict("Saved questions require a structured answer to the exact asking Thread"));
                    }
                }
                crate::steering::route(&mut directed, destination, &thread, objective.as_ref())?;
            }
            if let (Some(objective_id), Some(request_id)) = (
                directed
                    .payload
                    .get("objective_id")
                    .and_then(JsonValue::as_str),
                directed
                    .payload
                    .get("reply_to_request_id")
                    .and_then(JsonValue::as_str),
            ) {
                if sqlx::query_scalar::<_, i32>("SELECT 1 FROM events WHERE payload ->> 'objective_id' = $1 AND payload ->> 'reply_to_request_id' = $2 LIMIT 1")
                    .bind(objective_id).bind(request_id)
                    .fetch_optional(&mut *tx).await?.is_some()
                { return Err(crate::steering::conflict("This question already has an accepted reply")); }
            }
            Some(thread)
        } else {
            None
        };
        let agent_id = session.get::<String, _>("agent_id");
        let interrupted =
            if input_destination.is_none() && dispatch_mode == MessageDispatchMode::Interrupt {
                interrupt_dialogue_turn_in_tx(
                    &mut tx,
                    &agent_id,
                    &registry_context_id,
                    session_id,
                    &mut directed,
                )
                .await?
            } else {
                None
            };
        let mut claimed_event = directed;
        let dispatch_mode = crate::session_io::interruption::admit(
            &mut claimed_event,
            interrupted.as_ref(),
            dispatch_mode,
        );
        if input_destination.is_none() && dispatch_mode == MessageDispatchMode::FollowUp {
            let predecessor = sqlx::query_scalar::<_, String>(
                r#"SELECT thread.id
                   FROM session_message_requests request
                   JOIN thread_signals signal ON signal.event_id = request.event_id
                   JOIN threads thread ON thread.id = signal.thread_id
                   WHERE request.lane_id IS NULL AND request.session_id = $1
                     AND thread.session_id = request.session_id
                     AND thread.kind IN ('dialogue_turn', 'execution')
                     AND request.event_id != $2
                   ORDER BY request.created_at DESC, request.event_id DESC
                   LIMIT 1
                   FOR SHARE OF signal, thread"#,
            )
            .bind(session_id)
            .bind(&event.id)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(predecessor) = predecessor {
                claimed_event
                    .payload
                    .insert("after_thread_id".to_string(), json!(predecessor));
            }
        }
        let encounter_id = format!("principal_encounter_{}", claimed_event.id);
        let first_seen = sqlx::query(
            r#"INSERT INTO principal_context_encounters
               (context_id, principal_id, encounter_id, first_event_id, first_session_id, first_seen_at)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT(context_id, principal_id) DO NOTHING"#,
        )
        .bind(event_context_id)
        .bind(event_principal_id)
        .bind(&encounter_id)
        .bind(&claimed_event.id)
        .bind(session_id)
        .bind(
            claimed_event
                .timestamp
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        )
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        if first_seen {
            claimed_event
                .payload
                .insert("principal_first_seen_in_context".to_string(), json!(true));
            claimed_event
                .payload
                .insert("principal_encounter_id".to_string(), json!(encounter_id));
        }
        let appended = super::append_event_with_sequence_in_tx(&mut tx, &claimed_event).await?;
        if !appended.inserted {
            return Err(format!(
                "Event '{}' unexpectedly existed after its ingress request was newly claimed",
                claimed_event.id
            )
            .into());
        }
        if let Some(prepared) = prepared_user_input {
            super::user_input::commit_reply_in_tx(&mut tx, &claimed_event, prepared).await?;
        }
        if let Some(thread) = directed_thread {
            append_direct_thread_signal_in_tx(&mut tx, &claimed_event, &thread.id).await?;
        } else {
            append_dialogue_signal_in_tx(
                &mut tx,
                &agent_id,
                &registry_context_id,
                session_id,
                &claimed_event,
                appended.sequence,
                dispatch_mode,
            )
            .await?;
        }
        if let Some(lease) = crate::permission::write_roots::new_lease(&claimed_event, &agent_id)? {
            if super::approval::insert_lease(&mut *tx, &lease).await? != 1 {
                return Err("Cannot bind write_roots to the new Thread".into());
            }
        }
        let timestamp = event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query("UPDATE sessions SET updated_at = $1, last_activity_at = $1 WHERE id = $2")
            .bind(&timestamp)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;

        if session.get::<String, _>("attention_state") == "retired" {
            let restore_event_id = format!("runtime_session_restored_{}", event.id);
            let next_revision = session.get::<i64, _>("attention_revision") + 1;
            sqlx::query(
                r#"UPDATE sessions SET attention_state = 'active',
                   attention_revision = attention_revision + 1,
                   attention_reason = 'new directed user message',
                   attention_changed_at = $1, attention_event_id = $2,
                   updated_at = $1
                   WHERE id = $3 AND attention_state = 'retired'"#,
            )
            .bind(&timestamp)
            .bind(&restore_event_id)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
            let restore = Event {
                id: restore_event_id,
                sequence: None,
                timestamp: event.timestamp,
                actor: "Runtime-SessionAttention".to_string(),
                event_type: "runtime_control".to_string(),
                topic: "runtime/session_restored".to_string(),
                payload: json!({
                    "context_id": event_context_id,
                    "session_id": session_id,
                    "trigger_event_id": event.id,
                    "trigger_kind": "user_message",
                    "attention_revision": next_revision
                })
                .as_object()
                .unwrap()
                .clone(),
            };
            append_event_in_tx(&mut tx, &restore).await?;
        }
        tx.commit().await?;
        Ok(MessageClaim::Accepted {
            event: claimed_event,
            interrupted,
        })
    }

    async fn claim_session_signal(&self, event: &Event) -> Result<SessionSignalClaim, StoreError> {
        if event.event_type != TYPE_SESSION_SIGNAL || event.topic != "chat/session_signal" {
            return Err("Session Signal Event 类型或 topic 不正确".into());
        }
        let target_session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Session Signal 缺少目标 session_id")?;
        let target_context_id = event
            .payload
            .get("context_id")
            .and_then(JsonValue::as_str)
            .ok_or("Session Signal 缺少目标 context_id")?;
        let source_session_id = event
            .payload
            .get("source_session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Session Signal 缺少 source_session_id")?;
        let source_context_id = event
            .payload
            .get("source_context_id")
            .and_then(JsonValue::as_str)
            .ok_or("Session Signal 缺少 source_context_id")?;
        if target_session_id == source_session_id {
            return Err("session_signal 只能投递给另一个 Session".into());
        }

        let mut tx = self.pool.begin().await?;
        let target = sqlx::query(
            "SELECT agent_id, context_id, status FROM sessions WHERE id = $1 FOR UPDATE",
        )
        .bind(target_session_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| format!("目标 Session '{target_session_id}' 不存在"))?;
        let target_agent_id = target.get::<String, _>("agent_id");
        let target_registry_context_id = target.get::<String, _>("context_id");
        if target_registry_context_id != target_context_id {
            return Err(format!(
                "Session Signal 目标 Context 路由不一致：Event='{}'，Registry='{}'",
                target_context_id, target_registry_context_id
            )
            .into());
        }
        if target.get::<String, _>("status") == "archived" {
            tx.commit().await?;
            return Ok(SessionSignalClaim::InactiveSession);
        }
        let source = sqlx::query("SELECT agent_id, context_id FROM sessions WHERE id = $1")
            .bind(source_session_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| format!("来源 Session '{source_session_id}' 不存在"))?;
        let source_agent_id = source.get::<String, _>("agent_id");
        let source_registry_context_id = source.get::<String, _>("context_id");
        if source_registry_context_id != source_context_id {
            return Err(format!(
                "Session Signal 来源 Context 路由不一致：Event='{}'，Registry='{}'",
                source_context_id, source_registry_context_id
            )
            .into());
        }
        if source_agent_id != target_agent_id {
            return Err("session_signal 暂不允许跨 Agent 投递".into());
        }

        if let Some(existing_payload) =
            sqlx::query_scalar::<_, JsonValue>("SELECT payload FROM events WHERE id = $1")
                .bind(&event.id)
                .fetch_optional(&mut *tx)
                .await?
        {
            if existing_payload != JsonValue::Object(event.payload.clone()) {
                return Err(
                    format!("Session Signal Event ID '{}' 已绑定到不同消息", event.id).into(),
                );
            }
            tx.commit().await?;
            return Ok(SessionSignalClaim::Existing {
                event_id: event.id.clone(),
            });
        }

        match event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str)
            .filter(|id| !id.is_empty())
        {
            Some(principal_id) => {
                let principal_is_bound = sqlx::query_scalar::<_, String>(
                    r#"SELECT principal_id FROM session_principal_bindings
                       WHERE session_id = $1 AND principal_id = $2 AND unbound_at IS NULL
                       FOR SHARE"#,
                )
                .bind(target_session_id)
                .bind(principal_id)
                .fetch_optional(&mut *tx)
                .await?
                .is_some();
                if !principal_is_bound {
                    tx.rollback().await?;
                    return Ok(SessionSignalClaim::ForbiddenPrincipal {
                        principal_id: principal_id.to_string(),
                    });
                }
            }
            None => {
                let target_has_principal = sqlx::query_scalar::<_, bool>(
                    r#"SELECT EXISTS(
                         SELECT 1 FROM session_principal_bindings
                         WHERE session_id = $1 AND unbound_at IS NULL
                       )"#,
                )
                .bind(target_session_id)
                .fetch_one(&mut *tx)
                .await?;
                if target_has_principal {
                    tx.rollback().await?;
                    return Ok(SessionSignalClaim::ForbiddenPrincipal {
                        principal_id: "<missing>".to_string(),
                    });
                }
            }
        }

        let appended = super::append_event_with_sequence_in_tx(&mut tx, event).await?;
        if !appended.inserted {
            return Err(
                format!("Session Signal Event '{}' 在原子提交期间发生冲突", event.id).into(),
            );
        }
        append_dialogue_signal_in_tx(
            &mut tx,
            &target_agent_id,
            &target_registry_context_id,
            target_session_id,
            event,
            appended.sequence,
            MessageDispatchMode::FollowUp,
        )
        .await?;
        let timestamp = event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query("UPDATE sessions SET updated_at = $1, last_activity_at = $1 WHERE id = $2")
            .bind(&timestamp)
            .bind(target_session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        let mut accepted_event = event.clone();
        accepted_event.sequence = u64::try_from(appended.sequence).ok();
        Ok(SessionSignalClaim::Accepted {
            event: accepted_event,
        })
    }

    /// PostgreSQL counterpart of the atomic SQLite upgrade path: route validation, Event
    /// persistence, new DialogueTurn creation, and checkpoint-state cleanup complete in one
    /// transaction to remove the TOCTOU window. PostgreSQL has no session_mounts table, so route
    /// locking follows claim_session_signal and uses SELECT ... FOR UPDATE. The Wake Event itself
    /// becomes the new root_turn_id; the prior Thread and Activation are recorded only as
    /// source_thread_id and source_activation_id in the payload.
    async fn claim_background_thread_wake(
        &self,
        event: &Event,
        job_id: &str,
        expected_checkpoint_generation: u64,
        thread_id: &str,
    ) -> Result<BackgroundThreadWakeClaim, StoreError> {
        if event.event_type != crate::event::TYPE_TOOL_OUTPUT || event.topic != "chat/tool_output" {
            return Err("Background Thread Wake Event 类型或 topic 不正确".into());
        }
        let expected_generation_sql = i64::try_from(expected_checkpoint_generation)?;
        let mut tx = self.pool.begin().await?;
        let job = sqlx::query(
            "SELECT thread_id, context_id, session_id, tool_name, status, checkpoint_generation, checkpoint_due_at \
             FROM execution_jobs WHERE id = $1 FOR UPDATE",
        )
        .bind(job_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(job) = job else {
            tx.rollback().await?;
            return Ok(BackgroundThreadWakeClaim::StaleCheckpoint);
        };
        if job.get::<String, _>("thread_id") != thread_id
            || job.get::<String, _>("tool_name") != "exec/background"
        {
            return Err(format!(
                "Background Thread Wake Job '{}' 的 Thread/tool route 不一致",
                job_id
            )
            .into());
        }
        let job_context_id = job.get::<String, _>("context_id");
        let job_session_id = job.get::<String, _>("session_id");
        for (field, expected) in [
            ("task_id", job_id),
            ("thread_id", thread_id),
            ("context_id", job_context_id.as_str()),
            ("session_id", job_session_id.as_str()),
        ] {
            if event.payload.get(field).and_then(JsonValue::as_str) != Some(expected) {
                return Err(format!(
                    "Background Thread Wake Event '{}' 的 {field} 与 Job route 不一致",
                    event.id
                )
                .into());
            }
        }
        if let Some(existing) = sqlx::query(
            "SELECT s.thread_id, e.actor, e.type, e.topic, e.payload \
             FROM thread_signals s JOIN events e ON e.id = s.event_id \
             WHERE s.event_id = $1",
        )
        .bind(&event.id)
        .fetch_optional(&mut *tx)
        .await?
        {
            let existing_thread_id = existing.get::<String, _>("thread_id");
            if existing_thread_id != thread_id {
                return Err(format!(
                    "Background Thread Wake Event '{}' 已路由到不同 Thread",
                    event.id
                )
                .into());
            }
            if existing.get::<String, _>("actor") != event.actor
                || existing.get::<String, _>("type") != event.event_type
                || existing.get::<String, _>("topic") != event.topic
                || existing.get::<JsonValue, _>("payload")
                    != JsonValue::Object(event.payload.clone())
            {
                return Err(format!(
                    "Background Thread Wake Event ID '{}' 已绑定到不同事实",
                    event.id
                )
                .into());
            }
            sqlx::query(
                "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                 updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
                 AND checkpoint_due_at IS NOT NULL",
            )
            .bind(now_text())
            .bind(job_id)
            .bind(expected_generation_sql)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            return Ok(BackgroundThreadWakeClaim::Existing {
                event_id: event.id.clone(),
            });
        }
        let generation_matches = job
            .get::<Option<i64>, _>("checkpoint_generation")
            .is_some_and(|value| value == expected_generation_sql)
            && job.get::<Option<String>, _>("checkpoint_due_at").is_some();
        let status = job.get::<String, _>("status");
        if !generation_matches
            || matches!(
                status.as_str(),
                "succeeded" | "failed" | "cancelled" | "lost"
            )
        {
            tx.rollback().await?;
            return Ok(BackgroundThreadWakeClaim::StaleCheckpoint);
        }
        let thread_status =
            sqlx::query_scalar::<_, String>("SELECT status FROM threads WHERE id = $1 FOR SHARE")
                .bind(thread_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(thread_status) = thread_status else {
            tx.rollback().await?;
            return Ok(BackgroundThreadWakeClaim::MissingThread);
        };
        if matches!(thread_status.as_str(), "completed" | "failed" | "cancelled") {
            tx.rollback().await?;
            return Ok(BackgroundThreadWakeClaim::InactiveThread {
                status: thread_status,
            });
        }
        let cleared = sqlx::query(
            "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
             updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
             AND checkpoint_due_at IS NOT NULL",
        )
        .bind(now_text())
        .bind(job_id)
        .bind(expected_generation_sql)
        .execute(&mut *tx)
        .await?;
        if cleared.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(BackgroundThreadWakeClaim::StaleCheckpoint);
        }
        if !append_event_in_tx(&mut tx, event).await? {
            return Err(format!(
                "Background Thread Wake Event '{}' 在原子提交期间发生冲突",
                event.id
            )
            .into());
        }
        append_direct_thread_signal_in_tx(&mut tx, event, thread_id).await?;
        tx.commit().await?;
        Ok(BackgroundThreadWakeClaim::Accepted {
            event: event.clone(),
        })
    }

    async fn suppress_background_checkpoint(
        &self,
        event: &Event,
        job_id: &str,
        expected_checkpoint_generation: u64,
        outcome: &str,
        operator_attention: bool,
    ) -> Result<bool, StoreError> {
        let expected_generation_sql = i64::try_from(expected_checkpoint_generation)?;
        let mut tx = self.pool.begin().await?;
        let cleared = sqlx::query(
            "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
             updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
             AND checkpoint_due_at IS NOT NULL",
        )
        .bind(now_text())
        .bind(job_id)
        .bind(expected_generation_sql)
        .execute(&mut *tx)
        .await?;
        if cleared.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(false);
        }
        let audit = crate::memory::background_wake_audit_event(
            event,
            job_id,
            Some(expected_checkpoint_generation),
            outcome,
            operator_attention,
        );
        append_event_in_tx(&mut tx, &audit).await?;
        tx.commit().await?;
        Ok(true)
    }

    async fn claim_background_session_wake(
        &self,
        event: &Event,
        job_id: &str,
        expected_checkpoint_generation: Option<u64>,
    ) -> Result<BackgroundSessionWakeClaim, StoreError> {
        if event.event_type != TYPE_RUNTIME_WAKE || event.topic != "runtime/background_wake" {
            return Err("Background Session Wake Event 类型或 topic 不正确".into());
        }
        let target_session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Background Wake 缺少目标 session_id")?;
        let target_context_id = event
            .payload
            .get("context_id")
            .and_then(JsonValue::as_str)
            .ok_or("Background Wake 缺少目标 context_id")?;

        let mut tx = self.pool.begin().await?;
        let job_route = sqlx::query(
            "SELECT session_id, context_id, tool_name FROM execution_jobs WHERE id = $1 FOR UPDATE",
        )
        .bind(job_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(job_route) = job_route else {
            tx.rollback().await?;
            return Ok(BackgroundSessionWakeClaim::StaleCheckpoint);
        };
        let registered_session_id = job_route.get::<String, _>("session_id");
        let registered_context_id = job_route.get::<String, _>("context_id");
        if job_route.get::<String, _>("tool_name") != "exec/background" {
            return Err(format!("Background Wake Job '{job_id}' 不是 exec/background").into());
        }
        if registered_session_id != target_session_id || registered_context_id != target_context_id
        {
            if let Some(generation) = expected_checkpoint_generation {
                let cleared = sqlx::query(
                    "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                     updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(now_text())
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_job_route_conflict",
                true,
            );
            append_event_in_tx(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(BackgroundSessionWakeClaim::RouteConflict {
                registered_context_id,
            });
        }
        let target = sqlx::query(
            "SELECT agent_id, context_id, status FROM sessions WHERE id = $1 FOR UPDATE",
        )
        .bind(target_session_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(target) = target else {
            if let Some(generation) = expected_checkpoint_generation {
                let cleared = sqlx::query(
                    "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                     updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(now_text())
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_session_missing",
                true,
            );
            append_event_in_tx(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(BackgroundSessionWakeClaim::MissingSession);
        };
        let target_agent_id = target.get::<String, _>("agent_id");
        let target_registry_context_id = target.get::<String, _>("context_id");
        if target_registry_context_id != target_context_id {
            if let Some(generation) = expected_checkpoint_generation {
                let cleared = sqlx::query(
                    "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                     updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(now_text())
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_context_route_conflict",
                true,
            );
            append_event_in_tx(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(BackgroundSessionWakeClaim::RouteConflict {
                registered_context_id: target_registry_context_id,
            });
        }
        if target.get::<String, _>("status") == "archived" {
            if let Some(generation) = expected_checkpoint_generation {
                let cleared = sqlx::query(
                    "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                     updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(now_text())
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_session_archived",
                false,
            );
            append_event_in_tx(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(BackgroundSessionWakeClaim::ArchivedSession);
        }
        if let Some(principal_id) = event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str)
        {
            let principal_is_bound = sqlx::query_scalar::<_, String>(
                r#"SELECT principal_id FROM session_principal_bindings
                   WHERE session_id = $1 AND principal_id = $2 AND unbound_at IS NULL
                   FOR SHARE"#,
            )
            .bind(target_session_id)
            .bind(principal_id)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
            if !principal_is_bound {
                if let Some(generation) = expected_checkpoint_generation {
                    let cleared = sqlx::query(
                        "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                         updated_at = $1 WHERE id = $2 AND checkpoint_generation = $3 \
                         AND checkpoint_due_at IS NOT NULL",
                    )
                    .bind(now_text())
                    .bind(job_id)
                    .bind(i64::try_from(generation)?)
                    .execute(&mut *tx)
                    .await?;
                    if cleared.rows_affected() != 1 {
                        tx.rollback().await?;
                        return Ok(BackgroundSessionWakeClaim::StaleCheckpoint);
                    }
                }
                let audit = crate::memory::background_wake_audit_event(
                    event,
                    job_id,
                    expected_checkpoint_generation,
                    "background_wake_principal_unbound",
                    true,
                );
                append_event_in_tx(&mut tx, &audit).await?;
                tx.commit().await?;
                return Ok(BackgroundSessionWakeClaim::ForbiddenPrincipal {
                    principal_id: principal_id.to_string(),
                });
            }
        }
        // Exact replay is idempotent and must not create another DialogueTurn.
        if let Some(existing_payload) =
            sqlx::query_scalar::<_, JsonValue>("SELECT payload FROM events WHERE id = $1")
                .bind(&event.id)
                .fetch_optional(&mut *tx)
                .await?
        {
            if existing_payload != JsonValue::Object(event.payload.clone()) {
                return Err(
                    format!("Background Wake Event ID '{}' 已绑定到不同消息", event.id).into(),
                );
            }
            tx.commit().await?;
            return Ok(BackgroundSessionWakeClaim::Existing {
                event_id: event.id.clone(),
            });
        }
        // Generation-guarded checkpoint clear: a concurrently armed newer
        // checkpoint or a Job that no longer exists must not be clobbered.
        // Terminal-result Session fallback passes None and must not require a
        // live checkpoint generation.
        if let Some(expected_checkpoint_generation) = expected_checkpoint_generation {
            let expected_generation_sql = i64::try_from(expected_checkpoint_generation)
                .map_err(|_| "Background Wake checkpoint_generation 超出 INTEGER 范围")?;
            let cleared = sqlx::query(
                "UPDATE execution_jobs
                    SET revision = revision + 1, checkpoint_due_at = NULL, updated_at = $1
                  WHERE id = $2 AND checkpoint_generation = $3",
            )
            .bind(now_text())
            .bind(job_id)
            .bind(expected_generation_sql)
            .execute(&mut *tx)
            .await?;
            if cleared.rows_affected() != 1 {
                tx.rollback().await?;
                return Ok(BackgroundSessionWakeClaim::StaleCheckpoint);
            }
        }
        if !append_event_in_tx(&mut tx, event).await? {
            return Err(format!(
                "Background Wake Event '{}' 在原子提交期间发生冲突",
                event.id
            )
            .into());
        }
        // The wake Event is its own root: a fresh DialogueTurn that never
        // carries the terminal Thread's root_turn_id.
        let principal_id = event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str);
        let now = now_text();
        let thread_id = stable_thread_id(&event.id);
        sqlx::query(
            r#"INSERT INTO threads
               (id, revision, generation, agent_id, context_id, session_id,
                initiating_principal_id, root_turn_id, kind, status, control_state,
                executor_kind, lifetime, supervisor_kind, supervisor_id,
                supervision_generation, completion_contract_json, delivery_status,
                created_at, updated_at, response_annotations)
               VALUES ($1, 1, 1, $2, $3, $4, $5, $6, 'dialogue_turn', 'open',
                       'active', 'self', 'durable', 'runtime', 'dialogue-router', 1,
                       '{}'::jsonb, 'none', $7, $7, $8)"#,
        )
        .bind(&thread_id)
        .bind(&target_agent_id)
        .bind(&target_registry_context_id)
        .bind(target_session_id)
        .bind(principal_id)
        .bind(&event.id)
        .bind(&now)
        .bind(crate::memory::response_annotations_from_payload(&event.payload)?.as_str())
        .execute(&mut *tx)
        .await?;
        let sequence: i64 = sqlx::query_scalar("SELECT sequence FROM events WHERE id = $1")
            .bind(&event.id)
            .fetch_one(&mut *tx)
            .await?;
        sqlx::query(
            r#"INSERT INTO thread_signals
               (id, thread_id, thread_generation, event_id, principal_id, sequence, kind,
                parent_activation_id, status, created_at)
               VALUES ($1, $2, 1, $3, $4, $5, $6, NULL, 'pending', $7)"#,
        )
        .bind(stable_thread_signal_id(&event.id))
        .bind(&thread_id)
        .bind(&event.id)
        .bind(principal_id)
        .bind(sequence)
        .bind(&event.topic)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE sessions SET updated_at = $1, last_activity_at = $1 WHERE id = $2")
            .bind(&now)
            .bind(target_session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(BackgroundSessionWakeClaim::Accepted {
            event: event.clone(),
        })
    }
}
