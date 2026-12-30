use super::*;
use crate::orchestrator::context::cognitive_version::{writable, writable_index};

pub(super) async fn project_attention_acknowledgement_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
    context_id: &str,
    sequence: u64,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if event.topic != "runtime/attention_acknowledged" {
        return Ok(());
    }
    let key = event
        .payload
        .get("key")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 key")?;
    let source_kind = event
        .payload
        .get("source_kind")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 source_kind")?;
    let source_id = event
        .payload
        .get("source_id")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 source_id")?;
    let source_revision = event
        .payload
        .get("source_revision")
        .and_then(JsonValue::as_u64)
        .ok_or("attention acknowledgement 缺少 source_revision")?;
    let acknowledged_by = event
        .payload
        .get("acknowledged_by")
        .and_then(JsonValue::as_str)
        .ok_or("attention acknowledgement 缺少 acknowledged_by")?;
    sqlx::query(
        r#"INSERT INTO attention_acknowledgements
           (context_id, key, event_id, event_sequence, source_kind, source_id,
            source_revision, acknowledged_by, rationale, acknowledged_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(context_id, key) DO UPDATE SET
             event_id = excluded.event_id,
             event_sequence = excluded.event_sequence,
             source_kind = excluded.source_kind,
             source_id = excluded.source_id,
             source_revision = excluded.source_revision,
             acknowledged_by = excluded.acknowledged_by,
             rationale = excluded.rationale,
             acknowledged_at = excluded.acknowledged_at
           WHERE excluded.event_sequence > attention_acknowledgements.event_sequence"#,
    )
    .bind(context_id)
    .bind(key)
    .bind(&event.id)
    .bind(i64::try_from(sequence)?)
    .bind(source_kind)
    .bind(source_id)
    .bind(i64::try_from(source_revision)?)
    .bind(acknowledged_by)
    .bind(event.payload.get("rationale").and_then(JsonValue::as_str))
    .bind(
        event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn enqueue_recall_document_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    document: &RecallDocument,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if writable_index::shared_doc(document) {
        return Ok(());
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let document = crate::memory::canonicalize_recall_document(document.clone());
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, 'pending', 0, ?, ?, ?)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             generation = recall_projection_outbox.generation + 1,
             document_json = excluded.document_json,
             status = 'pending', attempts = 0,
             available_at = excluded.available_at,
             claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
             updated_at = excluded.updated_at"#,
    )
    .bind(&document.context_id)
    .bind(document.document_kind.as_str())
    .bind(&document.document_id)
    .bind(serde_json::to_string(&document)?)
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn enqueue_event_recall_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
    context_id: &str,
    retired: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if writable::is_branch(context_id) && writable_index::inherited_event(context_id, &event.id) {
        return Ok(());
    }
    if !crate::memory::event_has_recall_value(event) {
        return Ok(());
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, created_at, updated_at)
           VALUES (?, 'event', ?, 1, ?, 'pending', 0, ?, ?, ?)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             generation = recall_projection_outbox.generation + 1,
             document_json = excluded.document_json,
             status = 'pending', attempts = 0,
             available_at = excluded.available_at,
             claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
             updated_at = excluded.updated_at"#,
    )
    .bind(context_id)
    .bind(&event.id)
    .bind(serde_json::json!({ "retired": retired }).to_string())
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn project_session_timeline_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
    sequence: i64,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use crate::memory::session_timeline::MutationKind;

    project_event_lane_route(tx, event).await?;
    let Some(entry) = crate::memory::session_timeline::classify(event, sequence) else {
        return Ok(());
    };
    match entry.kind {
        MutationKind::Input | MutationKind::Progress => {
            sqlx::query(
                "INSERT OR IGNORE INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final, metadata_only) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?)",
            )
            .bind(&entry.session_id)
            .bind(&entry.entry_id)
            .bind(&entry.source_event_id)
            .bind(entry.source_sequence)
            .bind(&entry.root_turn_id)
            .bind(&entry.attempt_id)
            .bind(entry.visible_at_micros)
            .bind(entry.display_kind)
            .bind(entry.metadata_only)
            .execute(&mut **tx)
            .await?;
        }
        MutationKind::Stream => {
            let applied = sqlx::query(
                "INSERT INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) \
                 ON CONFLICT(session_id, entry_id) DO UPDATE SET \
                   output_visible_at_micros = COALESCE(session_message_timeline.output_visible_at_micros, excluded.output_visible_at_micros), \
                   visible_at_micros = COALESCE(session_message_timeline.output_visible_at_micros, excluded.output_visible_at_micros), \
                   source_event_id = CASE WHEN session_message_timeline.is_final = 0 AND excluded.source_sequence >= session_message_timeline.source_sequence \
                     THEN excluded.source_event_id ELSE session_message_timeline.source_event_id END, \
                   source_sequence = CASE WHEN session_message_timeline.is_final = 0 AND excluded.source_sequence >= session_message_timeline.source_sequence \
                     THEN excluded.source_sequence ELSE session_message_timeline.source_sequence END \
                 WHERE session_message_timeline.root_turn_id = excluded.root_turn_id \
                   AND session_message_timeline.attempt_id IS excluded.attempt_id",
            )
            .bind(&entry.session_id)
            .bind(&entry.entry_id)
            .bind(&entry.source_event_id)
            .bind(entry.source_sequence)
            .bind(&entry.root_turn_id)
            .bind(&entry.attempt_id)
            .bind(entry.visible_at_micros)
            .bind(entry.visible_at_micros)
            .bind(entry.display_kind)
            .execute(&mut **tx)
            .await?;
            if applied.rows_affected() != 1 {
                return Err("Session publication attempt was reused for another input root".into());
            }
        }
        MutationKind::Final => {
            let applied = sqlx::query(
                "INSERT INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 1) \
                 ON CONFLICT(session_id, entry_id) DO UPDATE SET \
                   source_event_id = CASE WHEN session_message_timeline.is_final = 0 OR excluded.source_sequence >= session_message_timeline.source_sequence \
                     THEN excluded.source_event_id ELSE session_message_timeline.source_event_id END, \
                   source_sequence = CASE WHEN session_message_timeline.is_final = 0 \
                     THEN excluded.source_sequence ELSE MAX(session_message_timeline.source_sequence, excluded.source_sequence) END, \
                   display_kind = CASE WHEN session_message_timeline.is_final = 0 OR excluded.source_sequence >= session_message_timeline.source_sequence \
                     THEN excluded.display_kind ELSE session_message_timeline.display_kind END, \
                   is_final = 1 \
                 WHERE session_message_timeline.root_turn_id = excluded.root_turn_id \
                   AND session_message_timeline.attempt_id IS excluded.attempt_id",
            )
            .bind(&entry.session_id)
            .bind(&entry.entry_id)
            .bind(&entry.source_event_id)
            .bind(entry.source_sequence)
            .bind(&entry.root_turn_id)
            .bind(&entry.attempt_id)
            .bind(entry.visible_at_micros)
            .bind(entry.display_kind)
            .execute(&mut **tx)
            .await?;
            if applied.rows_affected() != 1 {
                return Err("Session publication attempt was reused for another input root".into());
            }
        }
    }
    project_lane_in_transaction(tx, event, &entry).await?;
    Ok(())
}

pub(super) async fn append_event_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
) -> Result<i64, Box<dyn std::error::Error + Send + Sync>> {
    let payload = serde_json::to_string(&event.payload)?;
    let timestamp = event
        .timestamp
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
    let context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .or(session_id);
    let thread_id = causal_payload_string(event, "thread_id");
    let activation_id = causal_payload_string(event, "activation_id");
    let root_turn_id = causal_payload_string(event, "root_turn_id");
    let objective_id = causal_payload_string(event, "objective_id");
    let inserted = sqlx::query(
        "INSERT INTO events \
         (id, timestamp, actor, type, topic, context_id, session_id, thread_id, activation_id, root_turn_id, objective_id, payload) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&event.id)
    .bind(timestamp)
    .bind(&event.actor)
    .bind(&event.event_type)
    .bind(&event.topic)
    .bind(context_id)
    .bind(session_id)
    .bind(thread_id)
    .bind(activation_id)
    .bind(root_turn_id)
    .bind(objective_id)
    .bind(payload)
    .execute(&mut **tx)
    .await?;
    let sequence = inserted.last_insert_rowid();
    project_session_timeline_in_transaction(tx, event, sequence).await?;
    if let Some(context_id) = context_id {
        project_attention_acknowledgement_in_transaction(
            tx,
            event,
            context_id,
            u64::try_from(sequence).map_err(|_| "Event sequence 不能为负数")?,
        )
        .await?;
        enqueue_event_recall_in_transaction(tx, event, context_id, false).await?;
    }
    project_observation_in_transaction(tx, event).await?;
    for companion in crate::session_io::response::evaluation_publications(event) {
        Box::pin(append_event_in_transaction(tx, &companion)).await?;
    }
    Ok(sequence)
}

/// Commit the scheduler mailbox fact caused by one user message in the same
/// transaction as the immutable persisted Event.  A process crash after this
/// function commits can delay dispatch, but it cannot leave an Event without
/// its authoritative Signal.
pub(super) async fn append_dialogue_signal_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    session: &SessionRecord,
    event: &Event,
    sequence: i64,
    dispatch_mode: MessageDispatchMode,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let principal_id = event
        .payload
        .get("principal_id")
        .and_then(JsonValue::as_str);
    let requested_target_id = event.payload.get("target_id").and_then(JsonValue::as_str);
    let response_annotations = crate::memory::response_annotations_from_payload(&event.payload)?;
    let batch_limit = i64::try_from(DEFAULT_THREAD_SIGNAL_BATCH_LIMIT)?;
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);

    // Interrupt precreates this exact replacement before moving the original
    // Signals (their Thread foreign key must remain valid). Typed inputs do
    // not participate in legacy batching, but must reuse their own replacement
    // rather than inserting the same root twice. Never adopt a different route
    // or an already-activated generation under this identity.
    let replacement =
        if dispatch_mode == MessageDispatchMode::Interrupt && crate::event::is_input_event(event) {
            sqlx::query(
                r#"SELECT thread.generation,
                  (thread.agent_id = ? AND thread.context_id = ?
                   AND thread.session_id = ? AND thread.root_turn_id = ?
                   AND thread.generation = 1 AND thread.kind = 'dialogue_turn'
                   AND thread.status = 'open' AND thread.control_state = 'active'
                   AND thread.executor_kind = 'self' AND thread.executor_id IS NULL
                   AND thread.lifetime = 'durable' AND thread.supervisor_kind = 'runtime'
                   AND thread.supervisor_id = 'dialogue-router'
                   AND thread.supervision_generation = 1
                   AND thread.initiating_principal_id IS ?
                   AND (thread.target_id IS NULL OR thread.target_id IS ?)
                   AND thread.model_alias IS ? AND thread.reasoning_effort IS ?
                   AND thread.response_annotations = ?
                   AND NOT EXISTS (
                     SELECT 1 FROM thread_activations activation
                     WHERE activation.root_turn_id = thread.root_turn_id
                       AND activation.generation = thread.generation
                   )) AS matches_input
               FROM threads thread WHERE thread.id = ?"#,
            )
            .bind(&session.agent_id)
            .bind(&session.context_id)
            .bind(&session.id)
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
        .is_some_and(|row| row.get::<i64, _>("matches_input") != 1)
    {
        return Err("Interrupt replacement Thread does not match the accepted input route".into());
    }

    // Prefer the already-queued next DialogueTurn.  Its model input has not
    // started, so a consecutive user message belongs to that same batch.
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
           WHERE activation.session_id = ?
             AND activation.status = 'queued'
             AND activation.trigger_kind = 'chat/user_message'
             AND root_event.type = 'user_message'
             AND root_event.topic = 'chat/user_message'
             AND json_extract(root_event.payload, '$.request_write_roots') IS NULL
             AND thread.kind = 'dialogue_turn'
             AND thread.status = 'open'
             AND thread.control_state = 'active'
             AND COALESCE(
               json_extract(root_event.payload, '$.dispatch_mode'),
               'interrupt'
             ) = 'interrupt'
             AND (
               SELECT COUNT(*) FROM activation_signals links
               WHERE links.activation_id = activation.id
             ) < ?
             AND (
               activation.initiating_principal_id = ?
               OR (activation.initiating_principal_id IS NULL AND ? IS NULL)
             )
             AND (? IS NULL OR thread.target_id IS NULL OR thread.target_id = ?)
             AND json_extract(root_event.payload, '$.model_alias') IS ?
             AND json_extract(root_event.payload, '$.reasoning_effort') IS ?
             AND thread.response_annotations = ?
           ORDER BY activation.trigger_sequence, activation.id
           LIMIT 1"#,
        )
        .bind(&session.id)
        .bind(batch_limit)
        .bind(principal_id)
        .bind(principal_id)
        .bind(requested_target_id)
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
        // There may be a durable next batch whose Event+Signal committed just
        // before EventBus created its Activation. Fold into that oldest batch
        // rather than racing a second DialogueTurn into existence.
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
               WHERE thread.session_id = ?
                 AND thread.kind = 'dialogue_turn'
                 AND thread.status = 'open'
                 AND thread.control_state = 'active'
                 AND signal.status = 'pending'
                 AND root_event.type = 'user_message'
                 AND root_event.topic = 'chat/user_message'
             AND json_extract(root_event.payload, '$.request_write_roots') IS NULL
                 AND COALESCE(
                   json_extract(root_event.payload, '$.dispatch_mode'),
                   'interrupt'
                 ) = 'interrupt'
                 AND (
                   thread.initiating_principal_id = ?
                   OR (thread.initiating_principal_id IS NULL AND ? IS NULL)
                 )
                 AND (? IS NULL OR thread.target_id IS NULL OR thread.target_id = ?)
                 AND json_extract(root_event.payload, '$.model_alias') IS ?
                 AND json_extract(root_event.payload, '$.reasoning_effort') IS ?
                 AND thread.response_annotations = ?
                 AND NOT EXISTS (
                   SELECT 1 FROM thread_activations activation
                   WHERE activation.root_turn_id = thread.root_turn_id
                     AND activation.generation = thread.generation
                     AND activation.status IN ('queued', 'running')
                 )
               GROUP BY thread.id, thread.generation
               HAVING COUNT(*) < ?
               ORDER BY MIN(signal.sequence), thread.id
               LIMIT 1"#,
            )
            .bind(&session.id)
            .bind(principal_id)
            .bind(principal_id)
            .bind(requested_target_id)
            .bind(requested_target_id)
            .bind(event.payload.get("model_alias").and_then(JsonValue::as_str))
            .bind(
                event
                    .payload
                    .get("reasoning_effort")
                    .and_then(JsonValue::as_str),
            )
            .bind(response_annotations.as_str())
            .bind(batch_limit)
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
                   VALUES (?, 1, 1, ?, ?, ?, ?, ?, 'dialogue_turn', 'open', 'active',
                           'self', ?, 'durable', 'runtime', 'dialogue-router', 1, '{}',
                           'none', ?, ?, ?, ?, ?)"#,
            )
            .bind(&thread_id)
            .bind(&session.agent_id)
            .bind(&session.context_id)
            .bind(&session.id)
            .bind(principal_id)
            .bind(&event.id)
            .bind(requested_target_id)
            .bind(&now)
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
        let current_target_id =
            sqlx::query_scalar::<_, Option<String>>("SELECT target_id FROM threads WHERE id = ?")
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
                    "UPDATE threads SET target_id = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND target_id IS NULL",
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
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)"#,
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
            "SELECT COALESCE(MAX(ordinal), -1) + 1 FROM activation_signals WHERE activation_id = ?",
        )
        .bind(&activation_id)
        .fetch_one(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT INTO activation_signals (activation_id, signal_id, ordinal) VALUES (?, ?, ?)",
        )
        .bind(activation_id)
        .bind(signal_id)
        .bind(ordinal)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// Replace one exact in-flight DialogueTurn before it crosses the durable
/// Execution boundary. The already-claimed user Signals are moved back to a
/// fresh DialogueTurn so the replacement evaluation receives the complete
/// ordered input batch instead of losing the messages that were being read by
/// the cancelled model attempt.
pub(super) async fn interrupt_dialogue_turn_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    session: &SessionRecord,
    event: &mut Event,
) -> Result<Option<InterruptedDialogueTurn>, Box<dyn std::error::Error + Send + Sync>> {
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
            "SELECT event_id FROM session_message_requests WHERE session_id = ? AND client_message_id = ? AND lane_id IS NULL",
        )
        .bind(&session.id)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?,
        None => sqlx::query_scalar::<_, String>(
            "SELECT event_id FROM session_message_requests WHERE session_id = ? AND event_id != ? AND lane_id IS NULL ORDER BY created_at DESC, event_id DESC LIMIT 1",
        )
        .bind(&session.id)
        .bind(&event.id)
        .fetch_optional(&mut **tx)
        .await?,
    };
    let Some(predecessor) = predecessor else {
        return Ok(None);
    };
    let thinking = sqlx::query(
        r#"WITH predecessor AS (SELECT ? AS event_id)
           SELECT activation.id AS activation_id,
                  activation.root_turn_id AS root_turn_id,
                  thread.id AS thread_id,
                  thread.generation AS thread_generation,
                  thread.initiating_principal_id AS interrupt_principal,
                  json_extract(authority.payload, '$.request_write_roots') AS authority_write_roots
           FROM predecessor
           JOIN thread_signals signal ON signal.event_id = predecessor.event_id
           JOIN threads thread
             ON thread.id = signal.thread_id
            AND thread.generation = signal.thread_generation
           JOIN events authority ON authority.id = thread.root_turn_id
           JOIN thread_activations activation
             ON activation.root_turn_id = thread.root_turn_id
            AND activation.generation = thread.generation
           WHERE activation.session_id = ?
             AND (
               activation.status = 'running'
               OR (activation.status = 'queued' AND (? OR activation.parent_activation_id IS NOT NULL))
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
           LIMIT 1"#,
    )
    .bind(&predecessor)
    .bind(&session.id)
    .bind(requested.is_some())
    .fetch_optional(&mut **tx)
    .await?;
    let row = if let Some(row) = thinking {
        row
    } else {
        // A Provider wait terminalizes only the physical Activation. The
        // logical DialogueTurn deliberately remains open behind a durable
        // Resource dependency, so looking only for `status = 'running'`
        // makes a later interrupt miss it. A subsequent health/configuration
        // recovery can then replay the obsolete turn long after newer user
        // messages have completed.
        //
        // Treat that suspended handoff as still-thinking only while no
        // Activation in this Thread generation has released the dialogue lane
        // to physical Execution. A satisfied dependency is included to close
        // the narrow race where recovery wrote its direct Signal immediately
        // before this message acquired SQLite's writer slot.
        let waiting = sqlx::query(
            r#"WITH predecessor AS (SELECT ? AS event_id)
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
                        json_extract(dependency.metadata_json, '$.activation_id')
                      ) AS activation_id,
                      waiting_activation.root_turn_id AS root_turn_id,
                      thread.id AS thread_id,
                      thread.generation AS thread_generation,
                      thread.initiating_principal_id AS interrupt_principal,
                      json_extract(authority.payload, '$.request_write_roots') AS authority_write_roots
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
                AND dependency.required = 1
                AND dependency.status IN ('pending', 'satisfied')
                AND json_extract(dependency.metadata_json, '$.source') = 'provider_wait'
               JOIN thread_activations waiting_activation
                 ON waiting_activation.id = json_extract(
                      dependency.metadata_json,
                      '$.activation_id'
                    )
                AND waiting_activation.root_turn_id = thread.root_turn_id
                AND waiting_activation.generation = thread.generation
               WHERE thread.session_id = ?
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
               LIMIT 1"#,
        )
        .bind(&predecessor)
        .bind(&session.id)
        .fetch_optional(&mut **tx)
        .await?;
        let waiting = if waiting.is_none() && requested.is_some() {
            sqlx::query(
                r#"SELECT CAST(NULL AS TEXT) AS activation_id,
                          thread.root_turn_id AS root_turn_id, thread.id AS thread_id,
                          thread.generation AS thread_generation,
                          thread.initiating_principal_id AS interrupt_principal,
                          json_extract(authority.payload, '$.request_write_roots') AS authority_write_roots
                   FROM threads thread
                   JOIN events authority ON authority.id = thread.root_turn_id
                   JOIN thread_signals signal
                     ON signal.thread_id = thread.id AND signal.thread_generation = thread.generation
                   WHERE thread.session_id = ?
                     AND thread.root_turn_id = ?
                     AND signal.event_id = thread.root_turn_id AND signal.status = 'pending'
                     AND thread.kind = 'dialogue_turn' AND thread.status = 'open'
                     AND thread.control_state = 'active'
                     AND NOT EXISTS (
                       SELECT 1 FROM thread_activations activation
                       WHERE activation.root_turn_id = thread.root_turn_id
                         AND activation.generation = thread.generation
                     )"#,
            )
            .bind(&session.id)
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
                    .and_then(serde_json::Value::as_str))
    {
        return Ok(None);
    }
    let authority_write_roots = match row.get::<Option<String>, _>("authority_write_roots") {
        None => None,
        Some(raw) => match serde_json::from_str::<JsonValue>(&raw) {
            Ok(val) if val.is_null() => None,
            Ok(val) => Some(val),
            Err(_) => return Ok(None),
        },
    };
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
            "SELECT 1 FROM capability_leases WHERE id = ? AND status = 'active' LIMIT 1",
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
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);

    // The replacement Thread must exist before its replayed Signals are
    // rerouted because thread_signals.thread_id is a foreign key.
    {
        sqlx::query(
            r#"INSERT INTO threads
               (id, revision, generation, agent_id, context_id, session_id,
                initiating_principal_id, root_turn_id, kind, status, control_state,
                executor_kind, lifetime, supervisor_kind, supervisor_id,
                supervision_generation, completion_contract_json, delivery_status,
                created_at, updated_at, model_alias, reasoning_effort, response_annotations)
               VALUES (?, 1, 1, ?, ?, ?, ?, ?, 'dialogue_turn', 'open', 'active',
                       'self', 'durable', 'runtime', 'dialogue-router', 1, '{}',
                       'none', ?, ?, ?, ?, ?)"#,
        )
        .bind(&replacement_thread_id)
        .bind(&session.agent_id)
        .bind(&session.context_id)
        .bind(&session.id)
        .bind(principal_id)
        .bind(&event.id)
        .bind(&now)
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
        // Fence every still-local continuation and retire every pending
        // dependency in the same transaction as the Thread cancellation. A
        // concurrent recovery either wins before this transaction (and is
        // cancelled below) or observes the cancelled dependency/Thread; it
        // can never leave an executable wake for the obsolete turn.
        sqlx::query(
            r#"UPDATE thread_activations
               SET revision = revision + 1, status = 'cancelled', claimed_by = NULL,
                   lease_expires_at = NULL, updated_at = ?
               WHERE root_turn_id = ? AND generation = ?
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
               SET status = 'cancelled', updated_at = ?
               WHERE owner_kind = 'thread' AND owner_id = ?
                 AND owner_generation = ? AND status = 'pending'"#,
        )
        .bind(&now)
        .bind(&interrupted.thread_id)
        .bind(thread_generation)
        .execute(&mut **tx)
        .await?;
    }
    let thread = sqlx::query(
        r#"UPDATE threads
           SET revision = revision + 1, status = 'cancelled', updated_at = ?
           WHERE id = ? AND generation = ? AND kind = 'dialogue_turn'
             AND status = 'open'"#,
    )
    .bind(&now)
    .bind(&interrupted.thread_id)
    .bind(thread_generation)
    .execute(&mut **tx)
    .await?;
    if thread.rows_affected() != 1 {
        return Err("DialogueTurn 在原子打断期间已经终结".into());
    }

    // activation_signals.signal_id is globally unique. Remove the obsolete
    // claim before replaying the same durable Signals into the replacement
    // Thread; the old Activation remains auditable through its trigger Event.
    // Provider-wait inputs have already been acknowledged, while an actively
    // interrupted model still owns claimed inputs, so both states rearm here.
    sqlx::query(
        r#"DELETE FROM activation_signals
           WHERE signal_id IN (
               SELECT id FROM thread_signals
               WHERE thread_id = ? AND thread_generation = ?
                 AND kind = 'chat/user_message'
             )"#,
    )
    .bind(&interrupted.thread_id)
    .bind(thread_generation)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r#"UPDATE thread_signals
           SET thread_id = ?, thread_generation = 1, status = 'pending',
               claimed_at = NULL, acknowledged_at = NULL,
               parent_activation_id = NULL
           WHERE thread_id = ? AND thread_generation = ?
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

pub(super) async fn upsert_recall_document_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    document: &RecallDocument,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let started = std::time::Instant::now();
    let document = crate::memory::canonicalize_recall_document(document.clone());
    sqlx::query(
        r#"INSERT INTO recall_documents
           (context_id, document_kind, document_id, revision, searchable_text, preview,
            retired, updated_sequence, state_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             revision = excluded.revision,
             searchable_text = excluded.searchable_text,
             preview = excluded.preview,
             retired = excluded.retired,
             updated_sequence = excluded.updated_sequence,
             state_hash = excluded.state_hash
           WHERE excluded.document_kind = 'frame'
              OR excluded.updated_sequence >= recall_documents.updated_sequence"#,
    )
    .bind(&document.context_id)
    .bind(document.document_kind.as_str())
    .bind(&document.document_id)
    .bind(i64::try_from(document.revision)?)
    .bind(&document.searchable_text)
    .bind(&document.preview)
    .bind(i64::from(document.retired))
    .bind(i64::try_from(document.updated_sequence)?)
    .bind(&document.state_hash)
    .execute(&mut **tx)
    .await?;
    let elapsed = started.elapsed();
    let searchable_chars = document.searchable_text.chars().count();
    if elapsed >= std::time::Duration::from_millis(500) {
        tracing::warn!(
            context_id = %document.context_id,
            document_kind = %document.document_kind.as_str(),
            document_id = %document.document_id,
            searchable_chars,
            elapsed_ms = elapsed.as_millis(),
                event_code = "memory.sqlite.recall_upsert.slow",
                "Recall whole-document UPSERT with synchronous FTS trigger took too long"
        );
    } else {
        tracing::debug!(
            context_id = %document.context_id,
            document_kind = %document.document_kind.as_str(),
            document_id = %document.document_id,
            searchable_chars,
            elapsed_ms = elapsed.as_millis(),
                event_code = "memory.sqlite.recall_upsert.completed",
                "Recall whole-document UPSERT completed"
        );
    }
    Ok(())
}

pub(super) fn mind_snapshot_from_row(
    row: &SqliteRow,
) -> Result<MindSnapshotRecord, Box<dyn std::error::Error + Send + Sync>> {
    Ok(MindSnapshotRecord {
        id: row.get("id"),
        context_id: row.get("context_id"),
        revision: u64::try_from(row.get::<i64, _>("revision"))
            .map_err(|_| "Mind Snapshot revision 不能为负数")?,
        state: serde_json::from_str(&row.get::<String, _>("state_json"))?,
        state_hash: row.get("state_hash"),
        head_event_id: row.get("head_event_id"),
        created_at: parse_time(&row.get::<String, _>("created_at")),
    })
}

pub(super) async fn update_attention_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    update: &SessionAttentionUpdate,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let expected_revision = i64::try_from(update.expected_revision)
        .map_err(|_| "Session attention revision 超出 SQLite INTEGER 范围")?;
    let changed_at = update
        .changed_at
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let result = sqlx::query(
        r#"UPDATE session_mounts
           SET attention_state = ?, attention_revision = attention_revision + 1,
               attention_reason = ?, attention_changed_at = ?, attention_event_id = ?
           WHERE session_id = ? AND context_id = ? AND unmounted_at IS NULL
             AND attention_revision = ?"#,
    )
    .bind(update.state.as_str())
    .bind(&update.reason)
    .bind(changed_at)
    .bind(&update.event_id)
    .bind(&update.session_id)
    .bind(&update.context_id)
    .bind(expected_revision)
    .execute(&mut **tx)
    .await?;
    if result.rows_affected() != 1 {
        return Err(format!(
            "Session '{}' attention revision 冲突或 Context mount 不存在",
            update.session_id
        )
        .into());
    }
    Ok(())
}

pub(super) fn context_transaction_requires_snapshot(event: &Event, revision: u64) -> bool {
    revision.is_multiple_of(64)
        || event
            .payload
            .get("changes")
            .and_then(JsonValue::as_array)
            .is_some_and(|changes| {
                changes.iter().any(|change| {
                    matches!(
                        change.get("operation").and_then(JsonValue::as_str),
                        Some("checkpoint" | "rollback")
                    )
                })
            })
}

pub(super) async fn insert_mind_snapshot_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    context_id: &str,
    revision: u64,
    state_json: &str,
    state_hash: &str,
    head_event_id: &str,
    created_at: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let revision_sql =
        i64::try_from(revision).map_err(|_| "Mind Snapshot revision 超出 SQLite INTEGER 范围")?;
    sqlx::query(
        r#"INSERT INTO mind_snapshots
           (id, context_id, revision, state_json, state_hash, head_event_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(context_id, revision) DO UPDATE SET
             id = excluded.id,
             state_json = excluded.state_json,
             state_hash = excluded.state_hash,
             head_event_id = excluded.head_event_id,
             created_at = excluded.created_at"#,
    )
    .bind(format!("mind_snapshot_{context_id}_{revision}"))
    .bind(context_id)
    .bind(revision_sql)
    .bind(state_json)
    .bind(state_hash)
    .bind(head_event_id)
    .bind(created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn append_event_idempotent_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let payload = serde_json::to_string(&event.payload)?;
    let timestamp = event
        .timestamp
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
    let context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .or(session_id);
    let thread_id = causal_payload_string(event, "thread_id");
    let activation_id = causal_payload_string(event, "activation_id");
    let root_turn_id = causal_payload_string(event, "root_turn_id");
    let objective_id = causal_payload_string(event, "objective_id");
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO events \
         (id, timestamp, actor, type, topic, context_id, session_id, thread_id, activation_id, root_turn_id, objective_id, payload) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&event.id)
    .bind(&timestamp)
    .bind(&event.actor)
    .bind(&event.event_type)
    .bind(&event.topic)
    .bind(context_id)
    .bind(session_id)
    .bind(thread_id)
    .bind(activation_id)
    .bind(root_turn_id)
    .bind(objective_id)
    .bind(&payload)
    .execute(&mut **tx)
    .await?;
    if inserted.rows_affected() == 1 {
        let sequence = inserted.last_insert_rowid();
        project_session_timeline_in_transaction(tx, event, sequence).await?;
        if let Some(context_id) = context_id {
            let sequence = u64::try_from(sequence).map_err(|_| "Event sequence 不能为负数")?;
            project_attention_acknowledgement_in_transaction(tx, event, context_id, sequence)
                .await?;
            enqueue_event_recall_in_transaction(tx, event, context_id, false).await?;
        }
        project_observation_in_transaction(tx, event).await?;
        for companion in crate::session_io::response::evaluation_publications(event) {
            Box::pin(append_event_idempotent_in_transaction(tx, &companion)).await?;
        }
        return Ok(true);
    }
    let existing = sqlx::query(
        "SELECT timestamp, actor, type, topic, context_id, session_id, payload FROM events WHERE id = ?",
    )
    .bind(&event.id)
    .fetch_one(&mut **tx)
    .await?;
    let same = existing.get::<String, _>("timestamp") == timestamp
        && existing.get::<String, _>("actor") == event.actor
        && existing.get::<String, _>("type") == event.event_type
        && existing.get::<String, _>("topic") == event.topic
        && existing.get::<Option<String>, _>("context_id").as_deref() == context_id
        && existing.get::<Option<String>, _>("session_id").as_deref() == session_id
        && existing.get::<String, _>("payload") == payload;
    if !same {
        return Err(format!("Event ID '{}' 已被不同内容占用", event.id).into());
    }
    // Idempotent replay must not re-enqueue an already projected Event.
    Ok(false)
}

pub(super) fn event_has_projection_route(event: &Event) -> bool {
    event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .is_some()
        && (event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .is_some()
            || (event.topic == "chat/context_observation"
                && event
                    .payload
                    .get("context_wide")
                    .and_then(JsonValue::as_bool)
                    == Some(true)))
}

pub(super) async fn project_observation_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if !crate::event::is_context_observation(event) || !event_has_projection_route(event) {
        return Ok(());
    }
    let context_id = event
        .payload
        .get("context_id")
        .and_then(JsonValue::as_str)
        .expect("event_has_projection_route 已验证 context_id");
    let session_id = event.payload.get("session_id").and_then(JsonValue::as_str);
    sqlx::query(
        r#"INSERT OR IGNORE INTO session_projections
           (event_id, context_id, session_id, event_sequence)
           SELECT ?, ?, ?, rowid FROM events WHERE id = ?"#,
    )
    .bind(&event.id)
    .bind(context_id)
    .bind(session_id)
    .bind(&event.id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn stored_event_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event_id: &str,
    context_id: &str,
) -> Result<Option<Event>, Box<dyn std::error::Error + Send + Sync>> {
    let row = sqlx::query(
        r#"SELECT rowid AS event_sequence, id, timestamp, actor, type, topic, payload
           FROM events WHERE id = ? AND context_id = ?"#,
    )
    .bind(event_id)
    .bind(context_id)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|row| {
        let payload = serde_json::from_str(&row.get::<String, _>("payload"))?;
        Ok(Event {
            id: row.get("id"),
            sequence: u64::try_from(row.get::<i64, _>("event_sequence")).ok(),
            timestamp: parse_time(&row.get::<String, _>("timestamp")),
            actor: row.get("actor"),
            event_type: row.get("type"),
            topic: row.get("topic"),
            payload,
        })
    })
    .transpose()
}

pub(super) async fn mutate_session_projection_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    context_id: &str,
    mutation: &SessionProjectionMutation,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    for event_id in &mutation.retired_event_ids {
        sqlx::query("DELETE FROM session_projections WHERE event_id = ? AND context_id = ?")
            .bind(event_id)
            .bind(context_id)
            .execute(&mut **tx)
            .await?;
        if let Some(event) = stored_event_in_transaction(tx, event_id, context_id).await? {
            enqueue_event_recall_in_transaction(tx, &event, context_id, true).await?;
        }
    }
    for event_id in &mutation.restored_event_ids {
        if let Some(event) = stored_event_in_transaction(tx, event_id, context_id).await? {
            project_observation_in_transaction(tx, &event).await?;
            enqueue_event_recall_in_transaction(tx, &event, context_id, false).await?;
        }
    }
    Ok(())
}

/// Append the authoritative mailbox fact for an already-persisted internal
/// scheduler Event.  Event, Signal and the projection transition which caused
/// them share the caller's transaction, removing the former crash window
/// between Event append and Signal Outbox materialization.
pub(super) async fn append_direct_thread_signal_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
    thread_id: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    // Pre-scaffold failures and legacy Delegation repairs bypass the normal
    // result transaction, but still belong to the original parent Activation.
    let generation = if let Some(parent) = event
        .payload
        .get("parent_activation_id")
        .and_then(JsonValue::as_str)
        .filter(|_| event.payload.contains_key("delegation_id"))
    {
        let Some(generation) =
            sqlx::query_scalar::<_, i64>("SELECT generation FROM thread_activations WHERE id = ?")
                .bind(parent)
                .fetch_optional(&mut **tx)
                .await?
        else {
            return Ok(false);
        };
        Some(generation)
    } else {
        None
    };
    append_direct_signal_at_generation(tx, event, thread_id, generation).await
}

pub(super) async fn append_direct_signal_at_generation(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
    thread_id: &str,
    expected_generation: Option<i64>,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let thread =
        sqlx::query("SELECT generation, initiating_principal_id, status FROM threads WHERE id = ?")
            .bind(thread_id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| format!("Direct Thread Signal 目标 Thread '{thread_id}' 不存在"))?;
    if expected_generation
        .is_some_and(|generation| generation != thread.get::<i64, _>("generation"))
    {
        // Persist the immutable receipt without waking the superseding intent.
        return Ok(false);
    }
    let status: String = thread.get("status");
    let signal_id = crate::memory::stable_thread_signal_id(&event.id);
    let explicit_parent_activation_id = event
        .payload
        .get("parent_activation_id")
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);
    let causal_activation_id = event
        .payload
        .get("activation_id")
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);
    let parent_activation_id = if explicit_parent_activation_id.is_some() {
        explicit_parent_activation_id
    } else if let Some(candidate) = causal_activation_id {
        sqlx::query_scalar::<_, i64>("SELECT 1 FROM thread_activations WHERE id = ? LIMIT 1")
            .bind(&candidate)
            .fetch_optional(&mut **tx)
            .await?
            .map(|_| candidate)
    } else {
        None
    };
    if let Some(existing) = sqlx::query(
        "SELECT id, thread_id, parent_activation_id FROM thread_signals WHERE event_id = ?",
    )
    .bind(&event.id)
    .fetch_optional(&mut **tx)
    .await?
    {
        let existing_id: String = existing.get("id");
        let existing_thread_id: String = existing.get("thread_id");
        if existing_id != signal_id || existing_thread_id != thread_id {
            return Err(format!(
                "Direct Thread Signal Event '{}' 已路由到不同 Signal/Thread",
                event.id
            )
            .into());
        }
        let existing_parent_activation_id: Option<String> = existing.get("parent_activation_id");
        if let Some(parent_activation_id) = parent_activation_id.as_deref() {
            match existing_parent_activation_id.as_deref() {
                Some(existing) if existing != parent_activation_id => {
                    return Err(format!(
                        "Direct Thread Signal Event '{}' 已绑定不同 parent Activation",
                        event.id
                    )
                    .into());
                }
                None => {
                    sqlx::query(
                        "UPDATE thread_signals SET parent_activation_id = ? WHERE id = ? AND parent_activation_id IS NULL",
                    )
                    .bind(parent_activation_id)
                    .bind(&signal_id)
                    .execute(&mut **tx)
                    .await?;
                }
                Some(_) => {}
            }
        }
        // A recovery replay may run long after the owning Thread completed.
        // The immutable Event already caused its one Signal, so this is an
        // idempotent no-op rather than a new delivery to a terminal Thread.
        // Do not consume a pending Outbox row here: some atomic protocols use
        // it as the still-unpublished transport envelope for this same Signal.
        return Ok(false);
    }
    if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
        return Err(format!(
            "Direct Thread Signal 不能投递到已终结 Thread '{thread_id}' ({status})"
        )
        .into());
    }
    let sequence: i64 = sqlx::query_scalar("SELECT rowid FROM events WHERE id = ?")
        .bind(&event.id)
        .fetch_one(&mut **tx)
        .await?;
    let thread_generation: i64 = thread.get("generation");
    let principal_id: Option<String> = thread.get("initiating_principal_id");
    let inserted = sqlx::query(
        r#"INSERT OR IGNORE INTO thread_signals
           (id, thread_id, thread_generation, event_id, principal_id, sequence, kind,
            parent_activation_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)"#,
    )
    .bind(&signal_id)
    .bind(thread_id)
    .bind(thread_generation)
    .bind(&event.id)
    .bind(&principal_id)
    .bind(sequence)
    .bind(&event.topic)
    .bind(&parent_activation_id)
    .bind(
        event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
    )
    .execute(&mut **tx)
    .await?;
    let stored = sqlx::query(
        "SELECT id, thread_id, thread_generation, sequence, kind, parent_activation_id FROM thread_signals WHERE event_id = ?",
    )
    .bind(&event.id)
    .fetch_one(&mut **tx)
    .await?;
    if stored.get::<String, _>("id") != signal_id
        || stored.get::<String, _>("thread_id") != thread_id
        || stored.get::<i64, _>("thread_generation") != thread_generation
        || stored.get::<i64, _>("sequence") != sequence
        || stored.get::<String, _>("kind") != event.topic
        || stored.get::<Option<String>, _>("parent_activation_id") != parent_activation_id
    {
        return Err(format!(
            "Event '{}' 已被不同的 Direct Thread Signal route 占用",
            event.id
        )
        .into());
    }
    Ok(inserted.rows_affected() == 1)
}

/// Preserve a late physical result even when its logical continuation owner
/// has already reached a terminal state in another Runtime. Existing Signals
/// still take the strict idempotent validation path; only a brand-new wake to
/// a terminal Thread is suppressed.
pub(super) async fn append_execution_job_signal_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    event: &Event,
    thread_id: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let existing_signal: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM thread_signals WHERE event_id = ? LIMIT 1")
            .bind(&event.id)
            .fetch_optional(&mut **tx)
            .await?;
    if existing_signal.is_some() {
        return append_direct_thread_signal_in_transaction(tx, event, thread_id).await;
    }
    let status: String = sqlx::query_scalar("SELECT status FROM threads WHERE id = ?")
        .bind(thread_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| format!("Execution Job result 目标 Thread '{thread_id}' 不存在"))?;
    if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
        return Ok(false);
    }
    append_direct_thread_signal_in_transaction(tx, event, thread_id).await
}
