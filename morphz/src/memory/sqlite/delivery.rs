use super::*;

impl SqliteStore {
    // Queue before checkout: competing inputs shouldn't hold connections
    // while sleeping through SQLite's busy retries.
    // Only a contended claim needs a deadline and a pool-close listener.
    async fn message_writer_turn(&self) -> Result<tokio::sync::SemaphorePermit<'_>, sqlx::Error> {
        if let Ok(turn) = self.message_writer.try_acquire() {
            return Ok(turn);
        }
        self.pool
            .close_event()
            .do_until(tokio::time::timeout(
                self.pool.options().get_acquire_timeout(),
                self.message_writer.acquire(),
            ))
            .await?
            .map_err(|_| sqlx::Error::PoolTimedOut)?
            .map_err(|_| sqlx::Error::PoolClosed)
    }
}

#[async_trait::async_trait]
impl DeliveryIngressStore for SqliteStore {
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
        sqlx::query("UPDATE threads SET revision=revision WHERE id=?")
            .bind(thread)
            .execute(&mut *tx)
            .await?;
        let authorized: i64 = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM session_principal_bindings b JOIN sessions s ON s.id=b.session_id WHERE b.session_id=? AND b.principal_id=? AND b.unbound_at IS NULL AND s.status <> 'archived')").bind(session).bind(principal).fetch_one(&mut *tx).await?;
        if authorized == 0 {
            return Err("Principal no longer has access to this Session".into());
        }
        let previous: Option<String> = sqlx::query_scalar("SELECT payload FROM events WHERE id=?")
            .bind(&event.id)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some(previous) = previous {
            let previous: JsonValue = serde_json::from_str(&previous)?;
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
        let active: i64 = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM threads t JOIN thread_activations a ON a.root_turn_id=t.root_turn_id AND a.generation=t.generation WHERE t.id=? AND t.session_id=? AND a.id=? AND t.status='open' AND t.control_state='active' AND a.status='running' AND NOT EXISTS(SELECT 1 FROM thread_outcomes o WHERE o.root_turn_id=t.root_turn_id))").bind(thread).bind(session).bind(activation).fetch_one(&mut *tx).await?;
        if active == 0 {
            return Err("delivery_aborted: activation is cancelled, terminal or superseded".into());
        }
        append_event_in_transaction(&mut tx, event).await?;
        tx.commit().await?;
        Ok(true)
    }
    async fn message_event_id(
        &self,
        session_id: &str,
        client_message_id: &str,
    ) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(sqlx::query_scalar("SELECT event_id FROM session_message_requests WHERE session_id = ? AND client_message_id = ?")
            .bind(session_id).bind(client_message_id).fetch_optional(&self.pool).await?)
    }

    async fn commit_thread_delivery(
        &self,
        thread_ids: &[String],
        event: &Event,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() {
            return Err("Thread delivery 至少覆盖一个 thread_id".into());
        }
        let session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Thread delivery Event 缺少 session_id")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        for thread_id in thread_ids {
            let result = sqlx::query(
                "UPDATE threads SET revision = revision + 1, delivery_status = 'delivered', delivery_event_id = ?, updated_at = ? WHERE id = ? AND session_id = ? AND delivery_status IN ('pending', 'deferred')",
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
        append_event_in_transaction(&mut tx, event).await?;
        tx.commit().await?;
        Ok(true)
    }

    async fn claim_message(
        &self,
        session_id: &str,
        client_message_id: &str,
        event: &Event,
        dispatch_mode: MessageDispatchMode,
    ) -> Result<MessageClaim, Box<dyn std::error::Error + Send + Sync>> {
        let mut routed_event = event.clone();
        routed_event.payload.insert(
            "dispatch_mode".to_string(),
            serde_json::json!(dispatch_mode.as_str()),
        );
        let event = &routed_event;
        let event_session_id = event
            .payload
            .get("session_id")
            .and_then(|value| value.as_str())
            .ok_or("用户消息缺少 session_id")?;
        let event_context_id = event
            .payload
            .get("context_id")
            .and_then(|value| value.as_str())
            .ok_or("用户消息缺少 context_id")?;
        let event_principal_id = event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str)
            .ok_or("用户消息缺少 principal_id")?;
        let request_fingerprint = message_request_fingerprint(&event.payload)?;
        let references = event
            .payload
            .get("references")
            .and_then(JsonValue::as_array);
        let mut referenced_session_ids = Vec::new();
        let mut reference_shape_error = None;
        if let Some(references) = references {
            for reference in references {
                if reference.get("kind").and_then(JsonValue::as_str) != Some("session") {
                    reference_shape_error = Some("用户消息包含不支持的引用类型".to_string());
                    break;
                }
                let Some(referenced_session_id) =
                    reference.get("session_id").and_then(JsonValue::as_str)
                else {
                    reference_shape_error = Some("Session 引用缺少 session_id".to_string());
                    break;
                };
                referenced_session_ids.push(referenced_session_id.to_string());
            }
        }
        referenced_session_ids.sort();
        referenced_session_ids.dedup();

        // Declare before tx: commit, rollback or cancellation drops the
        // transaction before handing the turn to the next local claim.
        let _turn = self.message_writer_turn().await?;
        // BEGIN IMMEDIATE acquires SQLite's single-writer authority before any
        // mutable Session read.  The previous no-op UPDATE achieved the same
        // fencing at the cost of an extra statement on every message.
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        let session_row = sqlx::query(
            r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status,
                      s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                      s.created_at, s.updated_at, s.last_activity_at,
                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                      sm.attention_changed_at, sm.attention_event_id,
                      EXISTS(
                        SELECT 1 FROM session_principal_bindings binding
                        WHERE binding.session_id = s.id
                          AND binding.principal_id = ?
                          AND binding.unbound_at IS NULL
                      ) AS principal_is_bound
               FROM sessions s
               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
               WHERE s.id = ?"#,
        )
        .bind(event_principal_id)
        .bind(session_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| format!("Session '{}' 不存在", session_id))?;
        let session = session_from_row(&session_row);
        if event_session_id != session_id || event_context_id != session.context_id {
            return Err(format!(
                "消息路由与 Session Registry 不一致：请求 Session='{}'，Event Session='{}'，Event Context='{}'，Registry Context='{}'",
                session_id, event_session_id, event_context_id, session.context_id
            )
            .into());
        }
        if session.status == SessionStatus::Archived {
            tx.commit().await?;
            return Ok(MessageClaim::InactiveSession);
        }
        let principal_is_bound = session_row.get::<i64, _>("principal_is_bound") != 0;
        if !principal_is_bound {
            tx.commit().await?;
            return Ok(MessageClaim::ForbiddenPrincipal {
                principal_id: event_principal_id.to_string(),
            });
        }
        if crate::memory::version_capture::active() {
            crate::memory::version_capture::sqlite(&mut tx, session_id, event_principal_id).await?;
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            "INSERT OR IGNORE INTO session_message_requests (session_id, client_message_id, event_id, request_fingerprint, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(session_id)
        .bind(client_message_id)
        .bind(&event.id)
        .bind(&request_fingerprint)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 1 {
            // Preserve the authority/error ordering of the original ingress:
            // an unbound source Principal must not learn whether a supplied
            // reference is malformed. Existing idempotent requests also reach
            // fingerprint comparison before any newly supplied shape error.
            if let Some(message) = reference_shape_error {
                tx.rollback().await?;
                return Ok(MessageClaim::InvalidReference { message });
            }
            if let Some(references) = references {
                let authoritative_references = if referenced_session_ids.is_empty() {
                    HashMap::new()
                } else {
                    let ids_json = serde_json::to_string(&referenced_session_ids)?;
                    sqlx::query(
                        r#"SELECT s.id, s.agent_id, s.context_id, s.status,
                                  EXISTS(
                                    SELECT 1 FROM session_principal_bindings binding
                                    WHERE binding.session_id = s.id
                                      AND binding.principal_id = ?
                                      AND binding.unbound_at IS NULL
                                  ) AS principal_is_bound
                           FROM sessions s
                           WHERE s.id IN (
                             SELECT DISTINCT CAST(value AS TEXT) FROM json_each(?)
                           )
                           ORDER BY s.id"#,
                    )
                    .bind(event_principal_id)
                    .bind(ids_json)
                    .fetch_all(&mut *tx)
                    .await?
                    .into_iter()
                    .map(|row| {
                        (
                            row.get::<String, _>("id"),
                            (
                                row.get::<String, _>("agent_id"),
                                row.get::<String, _>("context_id"),
                                row.get::<String, _>("status"),
                                row.get::<i64, _>("principal_is_bound") != 0,
                            ),
                        )
                    })
                    .collect::<HashMap<_, _>>()
                };
                for reference in references {
                    let referenced_session_id = reference
                        .get("session_id")
                        .and_then(JsonValue::as_str)
                        .expect("reference shape was validated before opening the transaction");
                    let Some((
                        referenced_agent_id,
                        referenced_context_id,
                        referenced_status,
                        principal_is_bound,
                    )) = authoritative_references.get(referenced_session_id)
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
                            message: format!(
                                "Session 引用 '{referenced_session_id}' 的权威路由已改变"
                            ),
                        });
                    }
                    if referenced_agent_id != &session.agent_id {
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
                        let row = sqlx::query("SELECT * FROM objectives WHERE id = ?")
                            .bind(objective_id)
                            .fetch_optional(&mut *tx)
                            .await?
                            .ok_or("Input destination Objective does not exist")?;
                        Some(objective_from_row(&row)?)
                    }
                    _ => None,
                };
                let thread = if let Some(objective) = objective.as_ref() {
                    let root = crate::memory::objective_primary_execution_root_id(
                        &objective.id,
                        objective.generation,
                    );
                    let response_annotations = if let Some(protocol) =
                        sqlx::query_scalar::<_, String>(
                            "SELECT response_annotations FROM threads WHERE root_turn_id = ?",
                        )
                        .bind(&root)
                        .fetch_optional(&mut *tx)
                        .await?
                    {
                        protocol.parse()?
                    } else if let Some(payload) =
                        sqlx::query_scalar::<_, String>("SELECT payload FROM events WHERE id = ?")
                            .bind(&objective.source_event_id)
                            .fetch_optional(&mut *tx)
                            .await?
                    {
                        crate::memory::response_annotations_from_payload(&serde_json::from_str(
                            &payload,
                        )?)?
                    } else {
                        crate::response_annotations::Protocol::Off
                    };
                    ensure_thread_in_transaction(
                        &mut tx,
                        &crate::steering::objective_thread_with_annotations(
                            objective,
                            response_annotations,
                        ),
                    )
                    .await?
                } else {
                    let thread_id = match destination {
                        InputDestination::Thread { thread_id, .. }
                        | InputDestination::UserInput { thread_id, .. } => thread_id,
                        _ => unreachable!(),
                    };
                    let row = sqlx::query("SELECT * FROM threads WHERE id = ?")
                        .bind(thread_id)
                        .fetch_optional(&mut *tx)
                        .await?
                        .ok_or("Input destination Thread does not exist")?;
                    thread_from_row(&row)?
                };
                if let Some(reply) = destination.user_input_reply() {
                    prepared_user_input = Some(
                        user_input::prepare_reply_in_transaction(
                            &mut tx,
                            &mut directed,
                            &reply,
                            &thread,
                        )
                        .await?,
                    );
                } else {
                    if let InputDestination::Objective {
                        reply_to_request_id: Some(request_id),
                        ..
                    } = destination
                    {
                        if sqlx::query_scalar::<_, i64>("SELECT 1 FROM events WHERE id=? AND context_id=? AND topic='runtime/user_input_requested'")
                            .bind(request_id).bind(&thread.context_id).fetch_optional(&mut *tx).await?.is_some() {
                            return Err(crate::steering::conflict("Saved questions require a structured answer to the exact asking Thread"));
                        }
                    }
                    crate::steering::route(
                        &mut directed,
                        destination,
                        &thread,
                        objective.as_ref(),
                    )?;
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
                    let duplicate = sqlx::query_scalar::<_, i64>("SELECT 1 FROM events WHERE json_extract(payload, '$.objective_id') = ? AND json_extract(payload, '$.reply_to_request_id') = ? LIMIT 1")
                        .bind(objective_id).bind(request_id)
                        .fetch_optional(&mut *tx).await?.is_some();
                    if duplicate {
                        return Err(crate::steering::conflict(
                            "This question already has an accepted reply",
                        ));
                    }
                }
                Some(thread)
            } else {
                None
            };
            let interrupted =
                if input_destination.is_none() && dispatch_mode == MessageDispatchMode::Interrupt {
                    interrupt_dialogue_turn_in_transaction(&mut tx, &session, &mut directed).await?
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
                       WHERE request.lane_id IS NULL AND request.session_id = ?
                         AND thread.session_id = request.session_id
                         AND thread.kind IN ('dialogue_turn', 'execution')
                         AND request.event_id != ?
                       ORDER BY request.created_at DESC, request.event_id DESC
                       LIMIT 1"#,
                )
                .bind(session_id)
                .bind(&event.id)
                .fetch_optional(&mut *tx)
                .await?;
                if let Some(predecessor) = predecessor {
                    claimed_event.payload.insert(
                        "after_thread_id".to_string(),
                        serde_json::json!(predecessor),
                    );
                }
            }
            let encounter_id = format!("principal_encounter_{}", claimed_event.id);
            let first_seen = sqlx::query(
                r#"INSERT OR IGNORE INTO principal_context_encounters
                   (context_id, principal_id, encounter_id, first_event_id, first_session_id, first_seen_at)
                   VALUES (?, ?, ?, ?, ?, ?)"#,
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
                claimed_event.payload.insert(
                    "principal_first_seen_in_context".to_string(),
                    serde_json::json!(true),
                );
                claimed_event.payload.insert(
                    "principal_encounter_id".to_string(),
                    serde_json::json!(encounter_id),
                );
            }
            let timestamp = event
                .timestamp
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            let sequence = append_event_in_transaction(&mut tx, &claimed_event).await?;
            if let Some(prepared) = prepared_user_input {
                user_input::commit_reply_in_transaction(&mut tx, &claimed_event, prepared).await?;
            }
            if let Some(thread) = directed_thread {
                append_direct_thread_signal_in_transaction(&mut tx, &claimed_event, &thread.id)
                    .await?;
            } else {
                append_dialogue_signal_in_transaction(
                    &mut tx,
                    &session,
                    &claimed_event,
                    sequence,
                    dispatch_mode,
                )
                .await?;
            }
            if let Some(lease) =
                crate::permission::write_roots::new_lease(&claimed_event, &session.agent_id)?
            {
                if super::approval::insert_lease(&mut *tx, &lease).await? != 1 {
                    return Err("Cannot bind write_roots to the new Thread".into());
                }
            }
            sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
                .bind(&timestamp)
                .bind(&timestamp)
                .bind(session_id)
                .execute(&mut *tx)
                .await?;
            if session.attention_state == SessionAttentionState::Retired {
                let restore_event_id = format!("runtime_session_restored_{}", event.id);
                sqlx::query(
                    r#"UPDATE session_mounts
                       SET attention_state = 'active', attention_revision = attention_revision + 1,
                           attention_reason = 'new directed user message',
                           attention_changed_at = ?, attention_event_id = ?
                       WHERE session_id = ? AND context_id = ? AND unmounted_at IS NULL
                         AND attention_state = 'retired'"#,
                )
                .bind(&timestamp)
                .bind(&restore_event_id)
                .bind(session_id)
                .bind(event_context_id)
                .execute(&mut *tx)
                .await?;
                let restore = Event {
                    id: restore_event_id,
                    sequence: None,
                    timestamp: event.timestamp,
                    actor: "Runtime-SessionAttention".to_string(),
                    event_type: "runtime_control".to_string(),
                    topic: "runtime/session_restored".to_string(),
                    payload: [
                        (
                            "context_id".to_string(),
                            serde_json::json!(event_context_id),
                        ),
                        ("session_id".to_string(), serde_json::json!(session_id)),
                        ("trigger_event_id".to_string(), serde_json::json!(event.id)),
                        (
                            "trigger_kind".to_string(),
                            serde_json::json!("user_message"),
                        ),
                        (
                            "attention_revision".to_string(),
                            serde_json::json!(session.attention_revision + 1),
                        ),
                    ]
                    .into_iter()
                    .collect(),
                };
                append_event_in_transaction(&mut tx, &restore).await?;
            }
            tx.commit().await?;
            return Ok(MessageClaim::Accepted {
                event: claimed_event,
                interrupted,
            });
        }
        let existing = sqlx::query(
            "SELECT event_id, request_fingerprint FROM session_message_requests WHERE session_id = ? AND client_message_id = ?",
        )
        .bind(session_id)
        .bind(client_message_id)
        .fetch_one(&mut *tx)
        .await?;
        let existing_event_id = existing.get::<String, _>("event_id");
        let existing_fingerprint = match existing.get::<Option<String>, _>("request_fingerprint") {
            Some(fingerprint) => fingerprint,
            None => {
                let payload =
                    sqlx::query_scalar::<_, String>("SELECT payload FROM events WHERE id = ?")
                        .bind(&existing_event_id)
                        .fetch_optional(&mut *tx)
                        .await?
                        .ok_or_else(|| {
                            format!("消息幂等记录引用了不存在的 Event '{}'", existing_event_id)
                        })?;
                let payload = serde_json::from_str::<serde_json::Map<String, JsonValue>>(&payload)?;
                let fingerprint = message_request_fingerprint(&payload)?;
                sqlx::query(
                    "UPDATE session_message_requests SET request_fingerprint = ? WHERE session_id = ? AND client_message_id = ? AND request_fingerprint IS NULL",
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
        if existing_fingerprint == request_fingerprint {
            Ok(MessageClaim::Existing {
                event_id: existing_event_id,
            })
        } else {
            Ok(MessageClaim::Conflict {
                event_id: existing_event_id,
            })
        }
    }

    async fn claim_session_signal(
        &self,
        event: &Event,
    ) -> Result<SessionSignalClaim, Box<dyn std::error::Error + Send + Sync>> {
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
        // Acquire SQLite's writer before validating mutable Session state so
        // an archive cannot race this Event + Thread Signal commit.
        let locked = sqlx::query("UPDATE sessions SET updated_at = updated_at WHERE id = ?")
            .bind(target_session_id)
            .execute(&mut *tx)
            .await?;
        if locked.rows_affected() != 1 {
            tx.rollback().await?;
            return Err(format!("目标 Session '{target_session_id}' 不存在").into());
        }
        let target_row = sqlx::query(
            r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status,
                      s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                      s.created_at, s.updated_at, s.last_activity_at,
                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                      sm.attention_changed_at, sm.attention_event_id
               FROM sessions s
               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
               WHERE s.id = ?"#,
        )
        .bind(target_session_id)
        .fetch_one(&mut *tx)
        .await?;
        let target = session_from_row(&target_row);
        if target.context_id != target_context_id {
            return Err(format!(
                "Session Signal 目标 Context 路由不一致：Event='{}'，Registry='{}'",
                target_context_id, target.context_id
            )
            .into());
        }
        if target.status == SessionStatus::Archived {
            tx.commit().await?;
            return Ok(SessionSignalClaim::InactiveSession);
        }
        let source = sqlx::query("SELECT agent_id, context_id FROM sessions WHERE id = ?")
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
        if source_agent_id != target.agent_id {
            return Err("session_signal 暂不允许跨 Agent 投递".into());
        }

        if let Some(existing_payload) =
            sqlx::query_scalar::<_, String>("SELECT payload FROM events WHERE id = ?")
                .bind(&event.id)
                .fetch_optional(&mut *tx)
                .await?
        {
            let existing_payload =
                serde_json::from_str::<serde_json::Map<String, JsonValue>>(&existing_payload)?;
            if existing_payload != event.payload {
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
                let principal_is_bound = sqlx::query_scalar::<_, i64>(
                    r#"SELECT EXISTS(
                         SELECT 1 FROM session_principal_bindings
                         WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL
                       )"#,
                )
                .bind(target_session_id)
                .bind(principal_id)
                .fetch_one(&mut *tx)
                .await?
                    != 0;
                if !principal_is_bound {
                    tx.rollback().await?;
                    return Ok(SessionSignalClaim::ForbiddenPrincipal {
                        principal_id: principal_id.to_string(),
                    });
                }
            }
            None => {
                let target_has_principal = sqlx::query_scalar::<_, i64>(
                    r#"SELECT EXISTS(
                         SELECT 1 FROM session_principal_bindings
                         WHERE session_id = ? AND unbound_at IS NULL
                       )"#,
                )
                .bind(target_session_id)
                .fetch_one(&mut *tx)
                .await?
                    != 0;
                if target_has_principal {
                    tx.rollback().await?;
                    return Ok(SessionSignalClaim::ForbiddenPrincipal {
                        principal_id: "<missing>".to_string(),
                    });
                }
            }
        }

        let sequence = append_event_in_transaction(&mut tx, event).await?;
        // Follow-up here means only "do not batch/interrupt". The Event does
        // not carry MessageDispatchMode and remains a distinct internal root.
        append_dialogue_signal_in_transaction(
            &mut tx,
            &target,
            event,
            sequence,
            MessageDispatchMode::FollowUp,
        )
        .await?;
        let timestamp = event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
            .bind(&timestamp)
            .bind(&timestamp)
            .bind(target_session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        let mut accepted_event = event.clone();
        accepted_event.sequence = u64::try_from(sequence).ok();
        Ok(SessionSignalClaim::Accepted {
            event: accepted_event,
        })
    }

    async fn claim_background_thread_wake(
        &self,
        event: &Event,
        job_id: &str,
        expected_checkpoint_generation: u64,
        thread_id: &str,
    ) -> Result<crate::memory::BackgroundThreadWakeClaim, Box<dyn std::error::Error + Send + Sync>>
    {
        if event.event_type != crate::event::TYPE_TOOL_OUTPUT || event.topic != "chat/tool_output" {
            return Err("Background Thread Wake Event 类型或 topic 不正确".into());
        }
        let expected_generation_sql = i64::try_from(expected_checkpoint_generation)
            .map_err(|_| "Background Wake checkpoint_generation 超出 SQLite INTEGER 范围")?;
        let mut tx = self.pool.begin().await?;
        // One harmless UPDATE acquires SQLite's writer slot and makes the Job
        // generation read, Thread route decision, Event, Signal, and clear a
        // single serialized mutation.
        let locked = sqlx::query("UPDATE execution_jobs SET revision = revision WHERE id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        if locked.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(crate::memory::BackgroundThreadWakeClaim::StaleCheckpoint);
        }
        let job = sqlx::query(
            "SELECT thread_id, context_id, session_id, tool_name, status, checkpoint_generation, checkpoint_due_at \
             FROM execution_jobs WHERE id = ?",
        )
        .bind(job_id)
        .fetch_one(&mut *tx)
        .await?;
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
             WHERE s.event_id = ?",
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
            let existing_payload = serde_json::from_str::<serde_json::Map<String, JsonValue>>(
                &existing.get::<String, _>("payload"),
            )?;
            if existing.get::<String, _>("actor") != event.actor
                || existing.get::<String, _>("type") != event.event_type
                || existing.get::<String, _>("topic") != event.topic
                || existing_payload != event.payload
            {
                return Err(format!(
                    "Background Thread Wake Event ID '{}' 已绑定到不同事实",
                    event.id
                )
                .into());
            }
            // Heal checkpoint projections created by the pre-atomic path.
            sqlx::query(
                "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                 updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
                 AND checkpoint_due_at IS NOT NULL",
            )
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .bind(job_id)
            .bind(expected_generation_sql)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            return Ok(crate::memory::BackgroundThreadWakeClaim::Existing {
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
            return Ok(crate::memory::BackgroundThreadWakeClaim::StaleCheckpoint);
        }
        let thread_status =
            sqlx::query_scalar::<_, String>("SELECT status FROM threads WHERE id = ?")
                .bind(thread_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(thread_status) = thread_status else {
            tx.rollback().await?;
            return Ok(crate::memory::BackgroundThreadWakeClaim::MissingThread);
        };
        if matches!(thread_status.as_str(), "completed" | "failed" | "cancelled") {
            tx.rollback().await?;
            return Ok(crate::memory::BackgroundThreadWakeClaim::InactiveThread {
                status: thread_status,
            });
        }

        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let cleared = sqlx::query(
            "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
             updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
             AND checkpoint_due_at IS NOT NULL",
        )
        .bind(&now)
        .bind(job_id)
        .bind(expected_generation_sql)
        .execute(&mut *tx)
        .await?;
        if cleared.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(crate::memory::BackgroundThreadWakeClaim::StaleCheckpoint);
        }
        append_event_in_transaction(&mut tx, event).await?;
        append_direct_thread_signal_in_transaction(&mut tx, event, thread_id).await?;
        tx.commit().await?;
        Ok(crate::memory::BackgroundThreadWakeClaim::Accepted {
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
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let expected_generation_sql = i64::try_from(expected_checkpoint_generation)
            .map_err(|_| "Background Wake checkpoint_generation 超出 SQLite INTEGER 范围")?;
        let mut tx = self.pool.begin().await?;
        let cleared = sqlx::query(
            "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
             updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
             AND checkpoint_due_at IS NOT NULL",
        )
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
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
        append_event_in_transaction(&mut tx, &audit).await?;
        tx.commit().await?;
        Ok(true)
    }

    async fn claim_background_session_wake(
        &self,
        event: &Event,
        job_id: &str,
        expected_checkpoint_generation: Option<u64>,
    ) -> Result<crate::memory::BackgroundSessionWakeClaim, Box<dyn std::error::Error + Send + Sync>>
    {
        if event.event_type != crate::event::TYPE_RUNTIME_WAKE
            || event.topic != "runtime/background_wake"
        {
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
        // Lock the Job before trusting any route carried by the Event.  The
        // caller constructs this payload, but the Store owns the invariant
        // that a wake can only target the Job's immutable Session/Context.
        let job_locked = sqlx::query("UPDATE execution_jobs SET revision = revision WHERE id = ?")
            .bind(job_id)
            .execute(&mut *tx)
            .await?;
        if job_locked.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint);
        }
        let job_route = sqlx::query(
            "SELECT session_id, context_id, tool_name FROM execution_jobs WHERE id = ?",
        )
        .bind(job_id)
        .fetch_one(&mut *tx)
        .await?;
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
                     updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_job_route_conflict",
                true,
            );
            append_event_in_transaction(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(crate::memory::BackgroundSessionWakeClaim::RouteConflict {
                registered_context_id,
            });
        }
        // Acquire SQLite's writer before validating mutable Session state so
        // an archive cannot race this Event + DialogueTurn commit (same
        // discipline as claim_session_signal).
        let locked = sqlx::query("UPDATE sessions SET updated_at = updated_at WHERE id = ?")
            .bind(target_session_id)
            .execute(&mut *tx)
            .await?;
        if locked.rows_affected() != 1 {
            if let Some(generation) = expected_checkpoint_generation {
                let cleared = sqlx::query(
                    "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                     updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_session_missing",
                true,
            );
            append_event_in_transaction(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(crate::memory::BackgroundSessionWakeClaim::MissingSession);
        }
        let target_row = sqlx::query(
            r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status,
                      s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                      s.created_at, s.updated_at, s.last_activity_at,
                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                      sm.attention_changed_at, sm.attention_event_id
               FROM sessions s
               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
               WHERE s.id = ?"#,
        )
        .bind(target_session_id)
        .fetch_one(&mut *tx)
        .await?;
        let target = session_from_row(&target_row);
        if target.context_id != target_context_id {
            if let Some(generation) = expected_checkpoint_generation {
                let cleared = sqlx::query(
                    "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                     updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let registered_context_id = target.context_id.clone();
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_context_route_conflict",
                true,
            );
            append_event_in_transaction(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(crate::memory::BackgroundSessionWakeClaim::RouteConflict {
                registered_context_id,
            });
        }
        if target.status == SessionStatus::Archived {
            if let Some(generation) = expected_checkpoint_generation {
                let cleared = sqlx::query(
                    "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                     updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
                     AND checkpoint_due_at IS NOT NULL",
                )
                .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
                .bind(job_id)
                .bind(i64::try_from(generation)?)
                .execute(&mut *tx)
                .await?;
                if cleared.rows_affected() != 1 {
                    tx.rollback().await?;
                    return Ok(crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint);
                }
            }
            let audit = crate::memory::background_wake_audit_event(
                event,
                job_id,
                expected_checkpoint_generation,
                "background_wake_session_archived",
                false,
            );
            append_event_in_transaction(&mut tx, &audit).await?;
            tx.commit().await?;
            return Ok(crate::memory::BackgroundSessionWakeClaim::ArchivedSession);
        }
        if let Some(principal_id) = event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str)
        {
            let principal_is_bound = sqlx::query_scalar::<_, i64>(
                r#"SELECT EXISTS(
                     SELECT 1 FROM session_principal_bindings
                     WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL
                   )"#,
            )
            .bind(target_session_id)
            .bind(principal_id)
            .fetch_one(&mut *tx)
            .await?
                != 0;
            if !principal_is_bound {
                if let Some(generation) = expected_checkpoint_generation {
                    let cleared = sqlx::query(
                        "UPDATE execution_jobs SET revision = revision + 1, checkpoint_due_at = NULL, \
                         updated_at = ? WHERE id = ? AND checkpoint_generation = ? \
                         AND checkpoint_due_at IS NOT NULL",
                    )
                    .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
                    .bind(job_id)
                    .bind(i64::try_from(generation)?)
                    .execute(&mut *tx)
                    .await?;
                    if cleared.rows_affected() != 1 {
                        tx.rollback().await?;
                        return Ok(crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint);
                    }
                }
                let audit = crate::memory::background_wake_audit_event(
                    event,
                    job_id,
                    expected_checkpoint_generation,
                    "background_wake_principal_unbound",
                    true,
                );
                append_event_in_transaction(&mut tx, &audit).await?;
                tx.commit().await?;
                return Ok(
                    crate::memory::BackgroundSessionWakeClaim::ForbiddenPrincipal {
                        principal_id: principal_id.to_string(),
                    },
                );
            }
        }
        // Exact replay is idempotent and must not create another DialogueTurn.
        if let Some(existing_payload) =
            sqlx::query_scalar::<_, String>("SELECT payload FROM events WHERE id = ?")
                .bind(&event.id)
                .fetch_optional(&mut *tx)
                .await?
        {
            let existing_payload =
                serde_json::from_str::<serde_json::Map<String, JsonValue>>(&existing_payload)?;
            if existing_payload != event.payload {
                return Err(
                    format!("Background Wake Event ID '{}' 已绑定到不同消息", event.id).into(),
                );
            }
            tx.commit().await?;
            return Ok(crate::memory::BackgroundSessionWakeClaim::Existing {
                event_id: event.id.clone(),
            });
        }
        // Generation-guarded checkpoint clear: a concurrently armed newer
        // checkpoint or a Job that no longer exists must not be clobbered.
        // Terminal-result Session fallback passes None and must not require a
        // live checkpoint generation.
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        if let Some(expected_checkpoint_generation) = expected_checkpoint_generation {
            let expected_generation_sql = i64::try_from(expected_checkpoint_generation)
                .map_err(|_| "Background Wake checkpoint_generation 超出 SQLite INTEGER 范围")?;
            let cleared = sqlx::query(
                "UPDATE execution_jobs
                    SET revision = revision + 1, checkpoint_due_at = NULL, updated_at = ?
                  WHERE id = ? AND checkpoint_generation = ?",
            )
            .bind(&now)
            .bind(job_id)
            .bind(expected_generation_sql)
            .execute(&mut *tx)
            .await?;
            if cleared.rows_affected() != 1 {
                tx.rollback().await?;
                return Ok(crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint);
            }
        }
        append_event_in_transaction(&mut tx, event).await?;
        // The wake Event is its own root: a fresh DialogueTurn that never
        // carries the terminal Thread's root_turn_id.
        let principal_id = event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str);
        let thread_id = stable_thread_id(&event.id);
        sqlx::query(
            r#"INSERT INTO threads
               (id, revision, generation, agent_id, context_id, session_id,
                initiating_principal_id, root_turn_id, kind, status, control_state,
                executor_kind, lifetime, supervisor_kind, supervisor_id,
                supervision_generation, completion_contract_json, delivery_status,
                created_at, updated_at, response_annotations)
               VALUES (?, 1, 1, ?, ?, ?, ?, ?, 'dialogue_turn', 'open', 'active',
                       'self', 'durable', 'runtime', 'dialogue-router', 1, '{}',
                       'none', ?, ?, ?)"#,
        )
        .bind(&thread_id)
        .bind(&target.agent_id)
        .bind(&target.context_id)
        .bind(&target.id)
        .bind(principal_id)
        .bind(&event.id)
        .bind(&now)
        .bind(&now)
        .bind(crate::memory::response_annotations_from_payload(&event.payload)?.as_str())
        .execute(&mut *tx)
        .await?;
        let sequence = sqlx::query_scalar::<_, i64>("SELECT rowid FROM events WHERE id = ?")
            .bind(&event.id)
            .fetch_one(&mut *tx)
            .await?;
        sqlx::query(
            r#"INSERT INTO thread_signals
               (id, thread_id, thread_generation, event_id, principal_id, sequence, kind,
                parent_activation_id, status, created_at)
               VALUES (?, ?, 1, ?, ?, ?, ?, NULL, 'pending', ?)"#,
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
        sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
            .bind(&now)
            .bind(&now)
            .bind(target_session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(crate::memory::BackgroundSessionWakeClaim::Accepted {
            event: event.clone(),
        })
    }
}
