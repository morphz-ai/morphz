use super::*;

pub(crate) fn now_text() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

pub(in crate::memory::postgres) fn parse_time(value: &str) -> Result<DateTime<Utc>, StoreError> {
    // Morphz writes RFC 3339 timestamps, but the first PostgreSQL Execution
    // Target migration used `CURRENT_TIMESTAMP::text`, whose stable server
    // representation uses a space separator and may use an hour-only offset
    // (for example `2026-07-22 01:01:28.08005+00`). Accept that legacy value
    // so existing databases remain readable while all new writes stay RFC
    // 3339.
    let parsed = DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f%#z"))?;
    Ok(parsed.with_timezone(&Utc))
}

pub(in crate::memory::postgres) fn timer_from_row(
    row: &PgRow,
) -> Result<RuntimeTimerRecord, StoreError> {
    let kind = match row.get::<String, _>("kind").as_str() {
        "schedule" => RuntimeTimerKind::Schedule,
        "objective_wait" => RuntimeTimerKind::ObjectiveWait,
        "objective_lease" => RuntimeTimerKind::ObjectiveLease,
        "background_wake" => RuntimeTimerKind::BackgroundWake,
        "thread_wait" => RuntimeTimerKind::ThreadWait,
        "activation_lease" => RuntimeTimerKind::ActivationLease,
        "delivery_flush" => RuntimeTimerKind::DeliveryFlush,
        other => return Err(format!("未知 Runtime Timer kind: {other}").into()),
    };
    let status = match row.get::<String, _>("status").as_str() {
        "pending" => RuntimeTimerStatus::Pending,
        "claimed" => RuntimeTimerStatus::Claimed,
        "fired" => RuntimeTimerStatus::Fired,
        "cancelled" => RuntimeTimerStatus::Cancelled,
        other => return Err(format!("未知 Runtime Timer status: {other}").into()),
    };
    Ok(RuntimeTimerRecord {
        id: row.get("id"),
        generation: u64::try_from(row.get::<i64, _>("generation"))
            .map_err(|_| "Runtime Timer generation 不能为负数")?,
        kind,
        owner_id: row.get("owner_id"),
        due_at: parse_time(&row.get::<String, _>("due_at"))?,
        status,
        payload: row.get("payload_json"),
        claimed_by: row.get("claimed_by"),
        claim_expires_at: row
            .get::<Option<String>, _>("claim_expires_at")
            .as_deref()
            .map(parse_time)
            .transpose()?,
        last_error: row.get("last_error"),
        created_at: parse_time(&row.get::<String, _>("created_at"))?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
        fired_at: row
            .get::<Option<String>, _>("fired_at")
            .as_deref()
            .map(parse_time)
            .transpose()?,
    })
}

pub(in crate::memory::postgres) fn parse_objective_status(
    value: &str,
) -> Result<ObjectiveStatus, StoreError> {
    match value {
        "active" => Ok(ObjectiveStatus::Active),
        "paused" => Ok(ObjectiveStatus::Paused),
        "blocked" => Ok(ObjectiveStatus::Blocked),
        "completed" => Ok(ObjectiveStatus::Completed),
        "cancelled" => Ok(ObjectiveStatus::Cancelled),
        "failed" => Ok(ObjectiveStatus::Failed),
        other => Err(format!("未知 Objective 状态: {other}").into()),
    }
}

pub(in crate::memory::postgres) fn objective_from_row(
    row: &PgRow,
) -> Result<ObjectiveRecord, StoreError> {
    let wait_condition = row
        .get::<Option<JsonValue>, _>("wait_condition_json")
        .map(serde_json::from_value::<ObjectiveWaitCondition>)
        .transpose()?;
    let completion_intent = row
        .get::<Option<JsonValue>, _>("completion_intent_json")
        .map(serde_json::from_value::<ObjectiveCompletionIntent>)
        .transpose()?;
    Ok(ObjectiveRecord {
        model_alias: row.get("model_alias"),
        reasoning_effort: row.get("reasoning_effort"),
        id: row.get("id"),
        agent_id: row.get("agent_id"),
        context_id: row.get("context_id"),
        coordinator_session_id: row.get("coordinator_session_id"),
        delivery_session_id: row.get("delivery_session_id"),
        parent_objective_id: row.get("parent_objective_id"),
        source_event_id: row.get("source_event_id"),
        initiating_principal_id: row.get("initiating_principal_id"),
        stated_objective: row.get("stated_objective"),
        revision: u64::try_from(row.get::<i64, _>("revision"))?,
        generation: u64::try_from(row.get::<i64, _>("generation"))?,
        status: parse_objective_status(&row.get::<String, _>("status"))?,
        status_reason: row.get("status_reason"),
        wait_condition,
        completion_intent,
        active_evaluation_id: row.get("active_evaluation_id"),
        evaluation_lease_expires_at: row
            .get::<Option<String>, _>("evaluation_lease_expires_at")
            .as_deref()
            .map(parse_time)
            .transpose()?,
        continuation_sequence: u64::try_from(row.get::<i64, _>("continuation_sequence"))?,
        token_budget: row
            .get::<Option<i64>, _>("token_budget")
            .map(u64::try_from)
            .transpose()?,
        tokens_used: u64::try_from(row.get::<i64, _>("tokens_used"))?,
        time_used_seconds: u64::try_from(row.get::<i64, _>("time_used_seconds"))?,
        created_at: parse_time(&row.get::<String, _>("created_at"))?,
        updated_at: parse_time(&row.get::<String, _>("updated_at"))?,
    })
}

pub(in crate::memory::postgres) fn validate_stated_objective(
    stated_objective: &str,
) -> Result<&str, StoreError> {
    let stated_objective = stated_objective.trim();
    if stated_objective.is_empty() {
        return Err("Objective 目标不能为空".into());
    }
    if stated_objective.chars().count() > 1_000_000 {
        return Err("Objective 目标超过 1,000,000 字符上限".into());
    }
    Ok(stated_objective)
}

pub(in crate::memory::postgres) async fn project_attention_acknowledgement_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    context_id: &str,
    sequence: u64,
) -> Result<(), StoreError> {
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
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT(context_id, key) DO UPDATE SET
             event_id = EXCLUDED.event_id,
             event_sequence = EXCLUDED.event_sequence,
             source_kind = EXCLUDED.source_kind,
             source_id = EXCLUDED.source_id,
             source_revision = EXCLUDED.source_revision,
             acknowledged_by = EXCLUDED.acknowledged_by,
             rationale = EXCLUDED.rationale,
             acknowledged_at = EXCLUDED.acknowledged_at
           WHERE EXCLUDED.event_sequence > attention_acknowledgements.event_sequence"#,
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

pub(in crate::memory::postgres) async fn enqueue_recall_document_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    document: &RecallDocument,
) -> Result<(), StoreError> {
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let document = crate::memory::canonicalize_recall_document(document.clone());
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, created_at, updated_at)
           VALUES ($1, $2, $3, 1, $4, 'pending', 0, $5, $5, $5)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             generation = recall_projection_outbox.generation + 1,
             document_json = EXCLUDED.document_json,
             status = 'pending', attempts = 0,
             available_at = EXCLUDED.available_at,
             claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
             updated_at = EXCLUDED.updated_at"#,
    )
    .bind(&document.context_id)
    .bind(document.document_kind.as_str())
    .bind(&document.document_id)
    .bind(serde_json::to_value(&document)?)
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) async fn enqueue_event_recall_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    context_id: &str,
    retired: bool,
) -> Result<(), StoreError> {
    if !crate::memory::event_has_recall_value(event) {
        return Ok(());
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, created_at, updated_at)
           VALUES ($1, 'event', $2, 1, $3, 'pending', 0, $4, $4, $4)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             generation = recall_projection_outbox.generation + 1,
             document_json = EXCLUDED.document_json,
             status = 'pending', attempts = 0,
             available_at = EXCLUDED.available_at,
             claimed_by = NULL, claim_expires_at = NULL, last_error = NULL,
             updated_at = EXCLUDED.updated_at"#,
    )
    .bind(context_id)
    .bind(&event.id)
    .bind(serde_json::json!({ "retired": retired }))
    .bind(&now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) struct EventAppendInTx {
    pub(in crate::memory::postgres) inserted: bool,
    pub(in crate::memory::postgres) sequence: i64,
}

pub(in crate::memory::postgres) async fn project_session_timeline_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    sequence: i64,
) -> Result<(), StoreError> {
    use crate::memory::session_timeline::MutationKind;

    project_event_lane_route(tx, event).await?;
    let Some(entry) = crate::memory::session_timeline::classify(event, sequence) else {
        return Ok(());
    };
    match entry.kind {
        MutationKind::Input | MutationKind::Progress => {
            sqlx::query(
                "INSERT INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final, metadata_only) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, TRUE, $9) \
                 ON CONFLICT(session_id, entry_id) DO NOTHING",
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
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, FALSE) \
                 ON CONFLICT(session_id, entry_id) DO UPDATE SET \
                   output_visible_at_micros = COALESCE(session_message_timeline.output_visible_at_micros, EXCLUDED.output_visible_at_micros), \
                   visible_at_micros = COALESCE(session_message_timeline.output_visible_at_micros, EXCLUDED.output_visible_at_micros), \
                   source_event_id = CASE WHEN NOT session_message_timeline.is_final AND EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.source_event_id ELSE session_message_timeline.source_event_id END, \
                   source_sequence = CASE WHEN NOT session_message_timeline.is_final AND EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.source_sequence ELSE session_message_timeline.source_sequence END \
                 WHERE session_message_timeline.root_turn_id = EXCLUDED.root_turn_id \
                   AND session_message_timeline.attempt_id IS NOT DISTINCT FROM EXCLUDED.attempt_id",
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
        MutationKind::Final => {
            let applied = sqlx::query(
                "INSERT INTO session_message_timeline \
                 (session_id, entry_id, source_event_id, source_sequence, root_turn_id, \
                  attempt_id, visible_at_micros, output_visible_at_micros, display_kind, is_final) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, TRUE) \
                 ON CONFLICT(session_id, entry_id) DO UPDATE SET \
                   source_event_id = CASE WHEN NOT session_message_timeline.is_final OR EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.source_event_id ELSE session_message_timeline.source_event_id END, \
                   source_sequence = CASE WHEN NOT session_message_timeline.is_final \
                     THEN EXCLUDED.source_sequence ELSE GREATEST(session_message_timeline.source_sequence, EXCLUDED.source_sequence) END, \
                   display_kind = CASE WHEN NOT session_message_timeline.is_final OR EXCLUDED.source_sequence >= session_message_timeline.source_sequence \
                     THEN EXCLUDED.display_kind ELSE session_message_timeline.display_kind END, \
                   is_final = TRUE \
                 WHERE session_message_timeline.root_turn_id = EXCLUDED.root_turn_id \
                   AND session_message_timeline.attempt_id IS NOT DISTINCT FROM EXCLUDED.attempt_id",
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

pub(in crate::memory::postgres) async fn append_event_with_sequence_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
) -> Result<EventAppendInTx, StoreError> {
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
    let inserted_sequence = sqlx::query_scalar::<_, i64>(
        r#"INSERT INTO events
           (id, timestamp, actor, type, topic, context_id, session_id,
            thread_id, activation_id, root_turn_id, objective_id, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT(id) DO NOTHING
           RETURNING sequence"#,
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
    .bind(JsonValue::Object(event.payload.clone()))
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(sequence) = inserted_sequence {
        crate::memory::cognitive_branch::postgres::execution_fact(tx, event).await?;
        project_session_timeline_in_tx(tx, event, sequence).await?;
        if let Some(context_id) = context_id {
            project_attention_acknowledgement_in_tx(
                tx,
                event,
                context_id,
                u64::try_from(sequence)?,
            )
            .await?;
            enqueue_event_recall_in_tx(tx, event, context_id, false).await?;
        }
        project_observation_in_tx(tx, event).await?;
        for companion in crate::session_io::response::evaluation_publications(event) {
            Box::pin(append_event_with_sequence_in_tx(tx, &companion)).await?;
        }
        return Ok(EventAppendInTx {
            inserted: true,
            sequence,
        });
    }
    let existing = sqlx::query(
        r#"SELECT sequence, timestamp, actor, type, topic, context_id, session_id, payload
           FROM events WHERE id = $1"#,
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
        && existing.get::<JsonValue, _>("payload") == JsonValue::Object(event.payload.clone());
    if !same {
        return Err(format!("Event ID '{}' 已被不同内容占用", event.id).into());
    }
    // Idempotent replay must not re-enqueue an already projected Event.
    Ok(EventAppendInTx {
        inserted: false,
        sequence: existing.get("sequence"),
    })
}

pub(in crate::memory::postgres) async fn append_event_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
) -> Result<bool, StoreError> {
    Ok(append_event_with_sequence_in_tx(tx, event).await?.inserted)
}

pub(crate) async fn upsert_recall_document_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    document: &RecallDocument,
) -> Result<(), StoreError> {
    let document = crate::memory::canonicalize_recall_document(document.clone());
    let search_term_keys =
        crate::memory::lexical::recall_term_keys(document.searchable_text.split_whitespace());
    sqlx::query(
        r#"INSERT INTO recall_documents
           (context_id, document_kind, document_id, revision, searchable_text,
            search_term_keys, preview, retired, updated_sequence, state_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT(context_id, document_kind, document_id) DO UPDATE SET
             revision = EXCLUDED.revision,
             searchable_text = EXCLUDED.searchable_text,
             search_term_keys = EXCLUDED.search_term_keys,
             preview = EXCLUDED.preview,
             retired = EXCLUDED.retired,
             updated_sequence = EXCLUDED.updated_sequence,
             state_hash = EXCLUDED.state_hash
           WHERE EXCLUDED.document_kind = 'frame'
              OR EXCLUDED.updated_sequence >= recall_documents.updated_sequence"#,
    )
    .bind(&document.context_id)
    .bind(document.document_kind.as_str())
    .bind(&document.document_id)
    .bind(i64::try_from(document.revision)?)
    .bind(&document.searchable_text)
    .bind(&search_term_keys)
    .bind(&document.preview)
    .bind(document.retired)
    .bind(i64::try_from(document.updated_sequence)?)
    .bind(&document.state_hash)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) fn event_has_projection_route(event: &Event) -> bool {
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

pub(in crate::memory::postgres) async fn project_observation_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
) -> Result<(), StoreError> {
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
        r#"INSERT INTO session_projections
           (event_id, context_id, session_id, event_sequence)
           SELECT $1, $2, $3, sequence FROM events WHERE id = $1
           ON CONFLICT(event_id) DO NOTHING"#,
    )
    .bind(&event.id)
    .bind(context_id)
    .bind(session_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) async fn stored_event_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event_id: &str,
    context_id: &str,
) -> Result<Option<Event>, StoreError> {
    let row = sqlx::query(
        r#"SELECT sequence, id, timestamp, actor, type, topic, payload
           FROM events WHERE id = $1 AND context_id = $2"#,
    )
    .bind(event_id)
    .bind(context_id)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|row| {
        let payload = row.get::<JsonValue, _>("payload");
        Ok(Event {
            id: row.get("id"),
            sequence: u64::try_from(row.get::<i64, _>("sequence")).ok(),
            timestamp: parse_time(&row.get::<String, _>("timestamp"))?,
            actor: row.get("actor"),
            event_type: row.get("type"),
            topic: row.get("topic"),
            payload: serde_json::from_value(payload)?,
        })
    })
    .transpose()
}

pub(in crate::memory::postgres) async fn mutate_session_projection_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    mutation: &SessionProjectionMutation,
) -> Result<(), StoreError> {
    for event_id in &mutation.retired_event_ids {
        let physical = crate::orchestrator::context::ContextEngine::physical_branch_reference(
            context_id, event_id,
        )?;
        let event_id = physical.as_str();
        sqlx::query("DELETE FROM session_projections WHERE event_id = $1 AND context_id = $2")
            .bind(event_id)
            .bind(context_id)
            .execute(&mut **tx)
            .await?;
        if let Some(event) = stored_event_in_tx(tx, event_id, context_id).await? {
            enqueue_event_recall_in_tx(tx, &event, context_id, true).await?;
        }
    }
    for event_id in &mutation.restored_event_ids {
        let physical = crate::orchestrator::context::ContextEngine::physical_branch_reference(
            context_id, event_id,
        )?;
        let event_id = physical.as_str();
        if let Some(event) = stored_event_in_tx(tx, event_id, context_id).await? {
            project_observation_in_tx(tx, &event).await?;
            enqueue_event_recall_in_tx(tx, &event, context_id, false).await?;
        }
    }
    Ok(())
}

/// PostgreSQL counterpart of SQLite's direct internal scheduler delivery.
/// The caller owns the transaction which appended `event`, so no durable
/// internal state is ever represented by an eventually interpreted Outbox
/// row.
pub(in crate::memory::postgres) async fn append_direct_thread_signal_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    thread_id: &str,
) -> Result<bool, StoreError> {
    // Pre-scaffold failures and legacy Delegation repairs bypass the normal
    // result transaction, but still belong to the original parent Activation.
    let generation = if let Some(parent) = event
        .payload
        .get("parent_activation_id")
        .and_then(JsonValue::as_str)
        .filter(|_| event.payload.contains_key("delegation_id"))
    {
        let Some(generation) =
            sqlx::query_scalar::<_, i64>("SELECT generation FROM thread_activations WHERE id = $1")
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
    tx: &mut sqlx::Transaction<'_, Postgres>,
    event: &Event,
    thread_id: &str,
    expected_generation: Option<i64>,
) -> Result<bool, StoreError> {
    let thread = sqlx::query(
        "SELECT generation, initiating_principal_id, status FROM threads WHERE id = $1 FOR SHARE",
    )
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
        sqlx::query_scalar::<_, i64>(
            "SELECT 1::BIGINT FROM thread_activations WHERE id = $1 LIMIT 1",
        )
        .bind(&candidate)
        .fetch_optional(&mut **tx)
        .await?
        .map(|_| candidate)
    } else {
        None
    };
    if let Some(existing) = sqlx::query(
        "SELECT id, thread_id, parent_activation_id FROM thread_signals WHERE event_id = $1",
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
                        "UPDATE thread_signals SET parent_activation_id = $1 WHERE id = $2 AND parent_activation_id IS NULL",
                    )
                    .bind(parent_activation_id)
                    .bind(&signal_id)
                    .execute(&mut **tx)
                    .await?;
                }
                Some(_) => {}
            }
        }
        return Ok(false);
    }
    if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
        return Err(format!(
            "Direct Thread Signal 不能投递到已终结 Thread '{thread_id}' ({status})"
        )
        .into());
    }
    let sequence: i64 = sqlx::query_scalar("SELECT sequence FROM events WHERE id = $1")
        .bind(&event.id)
        .fetch_one(&mut **tx)
        .await?;
    let thread_generation: i64 = thread.get("generation");
    let principal_id: Option<String> = thread.get("initiating_principal_id");
    let inserted = sqlx::query(
        r#"INSERT INTO thread_signals
           (id, thread_id, thread_generation, event_id, principal_id, sequence, kind,
            parent_activation_id, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
           ON CONFLICT DO NOTHING"#,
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
        "SELECT id, thread_id, thread_generation, sequence, kind, parent_activation_id FROM thread_signals WHERE event_id = $1",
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

pub(in crate::memory::postgres) async fn insert_snapshot_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    context_id: &str,
    revision: u64,
    state_json: &JsonValue,
    state_hash: &str,
    head_event_id: &str,
    created_at: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        r#"INSERT INTO mind_snapshots
           (id, context_id, revision, state_json, state_hash, head_event_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT(context_id, revision) DO UPDATE SET
             id = EXCLUDED.id,
             state_json = EXCLUDED.state_json,
             state_hash = EXCLUDED.state_hash,
             head_event_id = EXCLUDED.head_event_id,
             created_at = EXCLUDED.created_at"#,
    )
    .bind(format!("mind_snapshot_{}_{}", context_id, revision))
    .bind(context_id)
    .bind(i64::try_from(revision)?)
    .bind(state_json)
    .bind(state_hash)
    .bind(head_event_id)
    .bind(created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) fn requires_snapshot(event: &Event, revision: u64) -> bool {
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
