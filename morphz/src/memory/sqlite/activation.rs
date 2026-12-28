use super::*;

impl SqliteStore {
    pub(in crate::memory::sqlite) async fn bind_activation_input_signals_once(
        &self,
        activation_id: &str,
        event_ids: &[String],
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        // SQLite transactions are deferred. Acquire the writer slot before
        // reading ownership so a competing terminal transition or dispatcher
        // cannot observe and claim the same pending Signal concurrently.
        let fenced = sqlx::query("UPDATE thread_activations SET revision = revision WHERE id = ?")
            .bind(activation_id)
            .execute(&mut *tx)
            .await?;
        if fenced.rows_affected() != 1 {
            return Err(format!("Thread Activation '{activation_id}' 不存在").into());
        }
        let route = sqlx::query(
            r#"SELECT activation.status AS activation_status,
                      activation.generation AS activation_generation,
                      thread.id AS thread_id,
                      thread.generation AS thread_generation
               FROM thread_activations activation
               JOIN threads thread
                 ON thread.root_turn_id = activation.root_turn_id
                AND thread.generation = activation.generation
               WHERE activation.id = ?"#,
        )
        .bind(activation_id)
        .fetch_one(&mut *tx)
        .await?;
        let activation_status: String = route.get("activation_status");
        if activation_status != ThreadActivationStatus::Running.as_str() {
            return Err(format!(
                "Thread Activation '{activation_id}' 不是 running，不能接管模型输入 Signal ({activation_status})"
            )
            .into());
        }
        let activation_generation: i64 = route.get("activation_generation");
        let thread_generation: i64 = route.get("thread_generation");
        let thread_id: String = route.get("thread_id");
        if activation_generation != thread_generation {
            return Err(format!("Thread Activation '{activation_id}' generation 已过期").into());
        }
        let mut next_ordinal: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(ordinal), -1) + 1 FROM activation_signals WHERE activation_id = ?",
        )
        .bind(activation_id)
        .fetch_one(&mut *tx)
        .await?;
        let mut selected_event_ids = HashSet::new();
        for event_id in event_ids {
            let row = sqlx::query(
                r#"SELECT signals.*, links.activation_id AS owner_activation_id
                   FROM thread_signals signals
                   LEFT JOIN activation_signals links ON links.signal_id = signals.id
                   WHERE signals.event_id = ?"#,
            )
            .bind(event_id)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(row) = row else {
                // Tool Outputs with wake_policy=none intentionally have no
                // scheduler Signal and therefore require no ownership record.
                continue;
            };
            let signal = thread_signal_from_row(&row)?;
            if signal.thread_id != thread_id || signal.thread_generation as i64 != thread_generation
            {
                return Err(format!(
                    "Thread Signal '{}' 不属于 Activation '{}' 的当前 Thread generation",
                    signal.id, activation_id
                )
                .into());
            }
            let owner: Option<String> = row.get("owner_activation_id");
            if let Some(owner) = owner {
                if owner != activation_id {
                    return Err(format!(
                        "Thread Signal '{}' 已由 Activation '{}' 接管",
                        signal.id, owner
                    )
                    .into());
                }
                selected_event_ids.insert(signal.event_id);
                continue;
            }
            if signal.status != ThreadSignalStatus::Pending {
                return Err(format!(
                    "Thread Signal '{}' 状态为 '{}' 但没有 Activation owner",
                    signal.id,
                    signal.status.as_str()
                )
                .into());
            }
            sqlx::query(
                "INSERT INTO activation_signals (activation_id, signal_id, ordinal) VALUES (?, ?, ?)",
            )
            .bind(activation_id)
            .bind(&signal.id)
            .bind(next_ordinal)
            .execute(&mut *tx)
            .await?;
            let claimed = sqlx::query(
                r#"UPDATE thread_signals
                   SET status = 'claimed', claimed_at = ?
                   WHERE id = ? AND thread_generation = ? AND status = 'pending'"#,
            )
            .bind(&now)
            .bind(&signal.id)
            .bind(thread_generation)
            .execute(&mut *tx)
            .await?;
            if claimed.rows_affected() != 1 {
                return Err(
                    format!("Thread Signal '{}' 在模型输入接管时发生并发冲突", signal.id).into(),
                );
            }
            next_ordinal = next_ordinal.saturating_add(1);
            selected_event_ids.insert(signal.event_id);
        }
        tx.commit().await?;
        Ok(self
            .list_activation_signals(activation_id)
            .await?
            .into_iter()
            .filter(|signal| selected_event_ids.contains(&signal.event_id))
            .collect())
    }
}

#[async_trait::async_trait]
impl ActivationStore for SqliteStore {
    async fn commit_context_transaction(
        &self,
        event: &Event,
        attention_updates: &[SessionAttentionUpdate],
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut tx = self.pool.begin().await?;
        for update in attention_updates {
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
            .execute(&mut *tx)
            .await?;
            if result.rows_affected() != 1 {
                return Err(format!(
                    "Session '{}' attention revision 冲突或 Context mount 不存在",
                    update.session_id
                )
                .into());
            }
        }
        append_event_in_transaction(&mut tx, event).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn claim_thread_signal_batch(
        &self,
        mut signal: NewThreadSignal,
        mut activation: NewThreadActivation,
        max_signals: usize,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if max_signals == 0 {
            return Err("Thread Signal batch limit must be greater than zero".into());
        }
        let sequence = i64::try_from(signal.sequence)
            .map_err(|_| "Thread Signal sequence exceeds the SQLite INTEGER range")?;
        let max_signals = i64::try_from(max_signals)
            .map_err(|_| "Thread Signal batch limit exceeds the SQLite INTEGER range")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;

        // A user may send several messages while the current DialogueTurn is
        // still evaluating. They are distinct immutable persisted Event facts, but
        // they belong to one *next* model input batch. Serialize by Session
        // before choosing that queued batch so two Runtime workers cannot
        // create parallel DialogueTurns for consecutive input.
        //
        // `ensure_thread` has already created the candidate root for this
        // Event. When a queued batch exists we route the Signal to that
        // Thread and remove the now-empty candidate below.
        let candidate_thread_id = signal.thread_id.clone();
        let mut joined_dialogue_activation = None;
        if signal.kind == "chat/user_message" {
            // A no-op write obtains SQLite's single-writer ownership before
            // the read/route decision. WAL permits concurrent readers, while
            // competing dialogue enqueues for this Session are serialized.
            sqlx::query("UPDATE sessions SET updated_at = updated_at WHERE id = ?")
                .bind(&activation.session_id)
                .execute(&mut *tx)
                .await?;

            let preexisting_signal_thread: Option<String> =
                sqlx::query_scalar("SELECT thread_id FROM thread_signals WHERE event_id = ?")
                    .bind(&signal.event_id)
                    .fetch_optional(&mut *tx)
                    .await?;
            if let Some(thread_id) = preexisting_signal_thread.as_ref() {
                signal.thread_id = thread_id.clone();
            }
            let candidate_thread = sqlx::query("SELECT * FROM threads WHERE id = ?")
                .bind(&signal.thread_id)
                .fetch_one(&mut *tx)
                .await?;
            let candidate_thread = thread_from_row(&candidate_thread)?;
            if preexisting_signal_thread.is_none()
                && candidate_thread.kind == ThreadKind::DialogueTurn
            {
                let queued = sqlx::query(
                    r#"SELECT queued.*, thread.id AS routed_thread_id,
                              thread.generation AS routed_thread_generation
                   FROM thread_activations queued
                   JOIN threads thread
                     ON thread.root_turn_id = queued.root_turn_id
                    AND thread.generation = queued.generation
                   WHERE queued.session_id = ?
                     AND queued.status = 'queued'
                     AND queued.trigger_kind = 'chat/user_message'
                     AND thread.kind = 'dialogue_turn'
                     AND thread.status = 'open'
                     AND thread.control_state = 'active'
                     AND thread.response_annotations = ?
                     AND (
                       SELECT COUNT(*)
                       FROM activation_signals links
                       WHERE links.activation_id = queued.id
                     ) < ?
                     AND (
                       queued.initiating_principal_id = ?
                       OR (
                         queued.initiating_principal_id IS NULL
                         AND ? IS NULL
                       )
                     )
                   ORDER BY queued.trigger_sequence, queued.id
                   LIMIT 1"#,
                )
                .bind(&activation.session_id)
                .bind(candidate_thread.response_annotations.as_str())
                .bind(max_signals)
                .bind(&signal.principal_id)
                .bind(&signal.principal_id)
                .fetch_optional(&mut *tx)
                .await?;
                if let Some(row) = queued {
                    signal.thread_id = row.get("routed_thread_id");
                    signal.thread_generation = sqlite_u64(&row, "routed_thread_generation")?;
                    joined_dialogue_activation = Some(thread_activation_from_row(&row)?);
                }
            }
        }

        // This first write serializes competing claims under SQLite WAL. The
        // immutable Event has already crossed the durable Event boundary before the
        // Orchestrator asks the scheduler to materialize its mailbox Signal.
        let inserted_signal = sqlx::query(
            r#"INSERT OR IGNORE INTO thread_signals
               (id, thread_id, thread_generation, event_id, principal_id, sequence, kind, parent_activation_id,
                status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)"#,
        )
        .bind(&signal.id)
        .bind(&signal.thread_id)
        .bind(i64::try_from(signal.thread_generation)?)
        .bind(&signal.event_id)
        .bind(&signal.principal_id)
        .bind(sequence)
        .bind(&signal.kind)
        .bind(&signal.parent_activation_id)
        .bind(&now)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;

        let stored_signal = sqlx::query("SELECT * FROM thread_signals WHERE event_id = ?")
            .bind(&signal.event_id)
            .fetch_one(&mut *tx)
            .await?;
        let mut stored_signal = thread_signal_from_row(&stored_signal)?;
        if !inserted_signal {
            // A retried claim may reconstruct the unused candidate Thread
            // before discovering that this immutable Event was already routed.
            // The committed Signal is the routing authority. Adopt both its
            // Thread identity and generation; the durable Thread below also
            // supplies the complete Activation route. Keeping only the
            // Thread ID while retaining the candidate root creates a route
            // that can never pass the invariant check or recover on replay.
            signal.thread_id = stored_signal.thread_id.clone();
            signal.thread_generation = stored_signal.thread_generation;
        }
        if stored_signal.principal_id.is_none() && signal.principal_id.is_some() {
            sqlx::query(
                "UPDATE thread_signals SET principal_id = ? WHERE id = ? AND principal_id IS NULL",
            )
            .bind(&signal.principal_id)
            .bind(&stored_signal.id)
            .execute(&mut *tx)
            .await?;
            stored_signal.principal_id =
                sqlx::query("SELECT principal_id FROM thread_signals WHERE id = ?")
                    .bind(&stored_signal.id)
                    .fetch_one(&mut *tx)
                    .await?
                    .get("principal_id");
        }
        if stored_signal.parent_activation_id.is_none() && signal.parent_activation_id.is_some() {
            sqlx::query(
                "UPDATE thread_signals SET parent_activation_id = ? WHERE id = ? AND parent_activation_id IS NULL",
            )
            .bind(&signal.parent_activation_id)
            .bind(&stored_signal.id)
            .execute(&mut *tx)
            .await?;
            stored_signal.parent_activation_id =
                sqlx::query("SELECT parent_activation_id FROM thread_signals WHERE id = ?")
                    .bind(&stored_signal.id)
                    .fetch_one(&mut *tx)
                    .await?
                    .get("parent_activation_id");
        }
        let routed_generation: i64 =
            sqlx::query_scalar("SELECT generation FROM threads WHERE id = ?")
                .bind(&stored_signal.thread_id)
                .fetch_one(&mut *tx)
                .await?;
        if stored_signal.thread_generation != u64::try_from(routed_generation)? {
            sqlx::query(
                r#"UPDATE thread_signals
                   SET status = 'acknowledged', acknowledged_at = ?
                   WHERE id = ? AND status = 'pending'"#,
            )
            .bind(&now)
            .bind(&stored_signal.id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            tracing::warn!(
                signal_id = %stored_signal.id,
                signal_generation = stored_signal.thread_generation,
                thread_generation = routed_generation,
                event_code = "memory.sqlite.thread_signal.stale_generation_quarantined",
                "Quarantined a Thread Signal from a stale generation"
            );
            return Ok(None);
        }
        if stored_signal.thread_id != signal.thread_id {
            return Err(format!(
                "Event '{}' is already routed through a different Thread Signal",
                signal.event_id
            )
            .into());
        }
        if stored_signal.thread_generation != signal.thread_generation {
            return Err(format!(
                "Event '{}' Thread Signal generation mismatch: durable={}, proposed={}",
                signal.event_id, stored_signal.thread_generation, signal.thread_generation
            )
            .into());
        }
        if signal.principal_id.is_some() && stored_signal.principal_id != signal.principal_id {
            return Err(format!(
                "Event '{}' Thread Signal Principal does not match the durable route",
                signal.event_id
            )
            .into());
        }
        if signal.parent_activation_id.is_some()
            && stored_signal.parent_activation_id != signal.parent_activation_id
        {
            return Err(format!(
                "Event '{}' Thread Signal parent Activation does not match the durable route",
                signal.event_id
            )
            .into());
        }

        if let Some(row) = sqlx::query(
            r#"SELECT ew.* FROM activation_signals links
               JOIN thread_activations ew ON ew.id = links.activation_id
               JOIN threads thread ON thread.root_turn_id = ew.root_turn_id
                                  AND thread.generation = ew.generation
               WHERE links.signal_id = ?"#,
        )
        .bind(&stored_signal.id)
        .fetch_optional(&mut *tx)
        .await?
        {
            let existing = thread_activation_from_row(&row)?;
            if candidate_thread_id != stored_signal.thread_id {
                sqlx::query(
                    r#"DELETE FROM threads
                       WHERE id = ?
                         AND NOT EXISTS (
                           SELECT 1 FROM thread_signals WHERE thread_id = ?
                         )
                         AND NOT EXISTS (
                           SELECT 1 FROM thread_activations
                           WHERE root_turn_id = threads.root_turn_id
                         )"#,
                )
                .bind(&candidate_thread_id)
                .bind(&candidate_thread_id)
                .execute(&mut *tx)
                .await?;
            }
            tx.commit().await?;
            return Ok(Some(existing));
        }

        if let Some(existing) = joined_dialogue_activation {
            let next_ordinal: i64 = sqlx::query_scalar(
                "SELECT COALESCE(MAX(ordinal), -1) + 1 FROM activation_signals WHERE activation_id = ?",
            )
            .bind(&existing.id)
            .fetch_one(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO activation_signals (activation_id, signal_id, ordinal) VALUES (?, ?, ?)",
            )
            .bind(&existing.id)
            .bind(&stored_signal.id)
            .bind(next_ordinal)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE thread_signals SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'pending'",
            )
            .bind(&now)
            .bind(&stored_signal.id)
            .execute(&mut *tx)
            .await?;
            if candidate_thread_id != signal.thread_id {
                sqlx::query(
                    r#"DELETE FROM threads
                       WHERE id = ?
                         AND NOT EXISTS (
                           SELECT 1 FROM thread_signals WHERE thread_id = ?
                         )
                         AND NOT EXISTS (
                           SELECT 1 FROM thread_activations
                           WHERE root_turn_id = threads.root_turn_id
                         )"#,
                )
                .bind(&candidate_thread_id)
                .bind(&candidate_thread_id)
                .execute(&mut *tx)
                .await?;
            }
            tx.commit().await?;
            tracing::debug!(
                session_id = %activation.session_id,
                activation_id = %existing.id,
                signal_id = %stored_signal.id,
                event_code = "memory.sqlite.dialogue_turn.input_batched",
                "Added consecutive user input to the next DialogueTurn batch"
            );
            return Ok(Some(existing));
        }

        let thread = sqlx::query("SELECT * FROM threads WHERE id = ?")
            .bind(&signal.thread_id)
            .fetch_one(&mut *tx)
            .await?;
        let mut thread = thread_from_row(&thread)?;
        if thread.initiating_principal_id.is_none() && stored_signal.principal_id.is_some() {
            sqlx::query(
                "UPDATE threads SET initiating_principal_id = ? WHERE id = ? AND initiating_principal_id IS NULL",
            )
            .bind(&stored_signal.principal_id)
            .bind(&thread.id)
            .execute(&mut *tx)
            .await?;
            thread.initiating_principal_id =
                sqlx::query("SELECT initiating_principal_id FROM threads WHERE id = ?")
                    .bind(&thread.id)
                    .fetch_one(&mut *tx)
                    .await?
                    .get("initiating_principal_id");
        }
        if thread.agent_id != activation.agent_id
            || thread.context_id != activation.context_id
            || thread.session_id != activation.session_id
            || thread.root_turn_id != activation.root_turn_id
        {
            if inserted_signal {
                return Err(format!(
                    "Thread Signal route mismatch: signal_id='{}', durable_thread_id='{}', durable_agent_id='{}', durable_context_id='{}', durable_session_id='{}', durable_root_turn_id='{}', proposed_activation_id='{}', proposed_agent_id='{}', proposed_context_id='{}', proposed_session_id='{}', proposed_root_turn_id='{}'",
                    stored_signal.id,
                    thread.id,
                    thread.agent_id,
                    thread.context_id,
                    thread.session_id,
                    thread.root_turn_id,
                    activation.id,
                    activation.agent_id,
                    activation.context_id,
                    activation.session_id,
                    activation.root_turn_id,
                )
                .into());
            }
            tracing::debug!(
                signal_id = %stored_signal.id,
                candidate_thread_id = %candidate_thread_id,
                durable_thread_id = %thread.id,
                candidate_root_turn_id = %activation.root_turn_id,
                durable_root_turn_id = %thread.root_turn_id,
                event_code = "memory.sqlite.thread_signal.durable_route_adopted",
                "Adopted the authoritative durable Thread route while materializing a pre-routed Signal"
            );
            activation.agent_id.clone_from(&thread.agent_id);
            activation.context_id.clone_from(&thread.context_id);
            activation.session_id.clone_from(&thread.session_id);
            activation.root_turn_id.clone_from(&thread.root_turn_id);
        }
        if candidate_thread_id != thread.id {
            sqlx::query(
                r#"DELETE FROM threads
                   WHERE id = ?
                     AND NOT EXISTS (
                       SELECT 1 FROM thread_signals WHERE thread_id = ?
                     )
                     AND NOT EXISTS (
                       SELECT 1 FROM thread_activations
                       WHERE root_turn_id = threads.root_turn_id
                     )"#,
            )
            .bind(&candidate_thread_id)
            .bind(&candidate_thread_id)
            .execute(&mut *tx)
            .await?;
        }

        // A terminal Thread cannot accept another physical result.  Dialogue
        // retry reopens the logical Thread and advances its generation in one
        // transaction before the retry Event is dispatched, so acknowledging
        // pending Signals here cannot consume a legitimate retry trigger.
        if thread.lifecycle.is_terminal() {
            sqlx::query(
                r#"UPDATE thread_signals
                   SET status = 'acknowledged', acknowledged_at = ?
                   WHERE thread_id = ? AND status = 'pending'"#,
            )
            .bind(&now)
            .bind(&thread.id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            return Ok(None);
        }
        if thread.control_state == ThreadControlState::Paused {
            // Keep every pending Signal durable. Resume only re-opens
            // scheduler admission; it must not require the user to resend the
            // event that originally made this Thread runnable.
            tx.commit().await?;
            return Ok(None);
        }

        if user_input::signal_blocked_in_transaction(&mut tx, &thread, &stored_signal.event_id)
            .await?
        {
            tx.commit().await?;
            return Ok(None);
        }

        // A directed Objective input is not a competing Evaluation. Keep its
        // immutable Signal pending until the current owner reaches a safe
        // boundary, including when approval suspension has retired its lease.
        if stored_signal.kind == "chat/steering"
            && sqlx::query_scalar::<_, i64>(
                r#"SELECT 1 FROM objectives o JOIN threads t ON t.id = ?
               WHERE t.kind = 'execution' AND t.supervisor_kind = 'objective'
                 AND t.origin_evaluation_id IS NULL AND t.supervisor_id = o.id
                 AND t.supervision_generation = o.generation
                 AND t.agent_id = o.agent_id AND t.context_id = o.context_id
                 AND t.session_id = o.coordinator_session_id
                 AND o.status = 'active' AND o.active_evaluation_id IS NOT NULL
                 AND (o.evaluation_lease_expires_at IS NULL OR o.evaluation_lease_expires_at > ?)"#,
            )
            .bind(&thread.id)
            .bind(&now)
            .fetch_optional(&mut *tx)
            .await?
            .is_some()
        {
            tx.commit().await?;
            return Ok(None);
        }

        // Signals produced by a physical Activation belong to that exact
        // Evaluation generation.  A late tool result from an old generation
        // must never be folded into a restarted DialogueTurn.  Signals without
        // a parent Activation (user input, retry and external wakeups) remain
        // eligible for the current generation.
        sqlx::query(
            r#"UPDATE thread_signals
               SET status = 'acknowledged', acknowledged_at = ?
               WHERE thread_id = ? AND status = 'pending'
                 AND parent_activation_id IS NOT NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM thread_activations parent
                   WHERE parent.id = thread_signals.parent_activation_id
                     AND parent.generation = ?
                 )"#,
        )
        .bind(&now)
        .bind(&thread.id)
        .bind(
            i64::try_from(thread.generation)
                .map_err(|_| "Thread generation 超出 SQLite INTEGER 范围")?,
        )
        .execute(&mut *tx)
        .await?;

        // One-way adoption for durable Activations created before explicit
        // Thread Signals existed. The matching trigger Event is unambiguous;
        // attaching it here avoids creating a second Activation or stranding
        // the recovered plan behind its own queued row.
        if let Some(row) = sqlx::query(
            r#"SELECT * FROM thread_activations
               WHERE root_turn_id = ? AND trigger_event_id = ?
                 AND generation = ?
                 AND status IN ('queued', 'running') LIMIT 1"#,
        )
        .bind(&thread.root_turn_id)
        .bind(&stored_signal.event_id)
        .bind(
            i64::try_from(thread.generation)
                .map_err(|_| "Thread generation 超出 SQLite INTEGER 范围")?,
        )
        .fetch_optional(&mut *tx)
        .await?
        {
            let existing = thread_activation_from_row(&row)?;
            sqlx::query(
                "INSERT OR IGNORE INTO activation_signals (activation_id, signal_id, ordinal) VALUES (?, ?, 0)",
            )
            .bind(&existing.id)
            .bind(&stored_signal.id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE thread_signals SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'pending'",
            )
            .bind(&now)
            .bind(&stored_signal.id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            return Ok(Some(existing));
        }

        // queued/running are the only Activation states that own Thread
        // single-flight. Historical waiting_* rows represent a completed
        // model activation waiting on a new physical Signal and must not block
        // its successor.
        let active = sqlx::query(
            "SELECT id FROM thread_activations WHERE root_turn_id = ? AND generation = ? AND status IN ('queued', 'running') LIMIT 1",
        )
        .bind(&thread.root_turn_id)
        .bind(
            i64::try_from(thread.generation)
                .map_err(|_| "Thread generation 超出 SQLite INTEGER 范围")?,
        )
        .fetch_optional(&mut *tx)
        .await?;
        if active.is_some() {
            tx.commit().await?;
            return Ok(None);
        }

        let pending = sqlx::query(
            r#"SELECT * FROM thread_signals
               WHERE thread_id = ? AND status = 'pending'
               ORDER BY sequence, id LIMIT ?"#,
        )
        .bind(&thread.id)
        .bind(max_signals)
        .fetch_all(&mut *tx)
        .await?;
        if pending.is_empty() {
            tx.commit().await?;
            return Ok(None);
        }
        let primary = thread_signal_from_row(&pending[0])?;
        // Normally the first pending Signal is also the Activation trigger.
        // Dialogue interruption is the intentional exception: older user
        // Signals are replayed ahead of the newly arrived Signal so the model
        // sees the original order, while the new Signal remains the unique
        // event that caused this replacement Activation to exist.
        let trigger = pending
            .iter()
            .map(thread_signal_from_row)
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .find(|pending_signal| pending_signal.event_id == activation.trigger_event_id)
            .unwrap_or_else(|| primary.clone());
        let activation_principal = activation
            .initiating_principal_id
            .as_ref()
            .or(trigger.principal_id.as_ref());
        if activation.initiating_principal_id.is_some()
            && trigger.principal_id.is_some()
            && activation.initiating_principal_id != trigger.principal_id
        {
            return Err(format!(
                "Activation '{}' Principal does not match its Trigger Signal",
                activation.id
            )
            .into());
        }
        if thread.initiating_principal_id.is_some()
            && activation_principal.is_some()
            && thread.initiating_principal_id.as_ref() != activation_principal
        {
            return Err(format!(
                "Thread '{}' Principal does not match Activation '{}'",
                thread.id, activation.id
            )
            .into());
        }
        let trigger_sequence = i64::try_from(trigger.sequence)
            .map_err(|_| "Activation trigger sequence exceeds the SQLite INTEGER range")?;
        sqlx::query(
            r#"INSERT INTO thread_activations
               (id, revision, generation, agent_id, context_id, session_id, initiating_principal_id, trigger_event_id,
                trigger_sequence, trigger_kind, parent_activation_id, root_turn_id,
                admission_rank, status, created_at, updated_at)
               VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 COALESCE((SELECT CASE
                   WHEN event.type IN ('user_message', 'session_message') THEN 0
                   WHEN ? = 'chat/thread_completion_ready' THEN 1
                   WHEN event.objective_id IS NOT NULL
                     OR json_type(event.payload, '$.objective_evaluation_id') IS NOT NULL
                     OR substr(event.topic, 1, 10) = 'objective/' THEN 2
                   WHEN json_extract(event.payload, '$.runtime_maintenance') = 1
                     OR event.topic IN ('runtime/context_maintenance', 'chat/context_maintenance') THEN 4
                   ELSE 3 END
                 FROM events AS event WHERE event.id = ?), 3),
                 'queued', ?, ?)"#,
        )
        .bind(&activation.id)
        .bind(i64::try_from(thread.generation).map_err(|_| "Thread generation 超出 SQLite INTEGER 范围")?)
        .bind(&activation.agent_id)
        .bind(&activation.context_id)
        .bind(&activation.session_id)
        .bind(activation_principal)
        .bind(&trigger.event_id)
        .bind(trigger_sequence)
        .bind(&trigger.kind)
        .bind(&trigger.parent_activation_id)
        .bind(&activation.root_turn_id)
        .bind(&trigger.kind)
        .bind(&trigger.event_id)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;

        let mut advances_clock = false;
        for row in &pending {
            let pending_signal = thread_signal_from_row(row)?;
            if let Some(event) =
                stored_event_in_transaction(&mut tx, &pending_signal.event_id, &thread.context_id)
                    .await?
            {
                if crate::event::advances_cognitive_clock(&event) {
                    advances_clock = true;
                    break;
                }
            }
        }
        if advances_clock {
            sqlx::query(
                r#"INSERT INTO context_cognitive_clocks
                   (context_id, tick, last_signal_batch_id, revision)
                   VALUES (?, 1, ?, 1)
                   ON CONFLICT(context_id) DO UPDATE SET
                     tick = context_cognitive_clocks.tick + 1,
                     last_signal_batch_id = excluded.last_signal_batch_id,
                     revision = context_cognitive_clocks.revision + 1
                   WHERE context_cognitive_clocks.last_signal_batch_id IS NULL
                      OR context_cognitive_clocks.last_signal_batch_id != excluded.last_signal_batch_id"#,
            )
            .bind(&thread.context_id)
            .bind(&activation.id)
            .execute(&mut *tx)
            .await?;
        }

        for (ordinal, row) in pending.iter().enumerate() {
            let pending_signal = thread_signal_from_row(row)?;
            let ordinal = i64::try_from(ordinal)
                .map_err(|_| "Activation Signal ordinal exceeds the SQLite INTEGER range")?;
            sqlx::query(
                "INSERT INTO activation_signals (activation_id, signal_id, ordinal) VALUES (?, ?, ?)",
            )
            .bind(&activation.id)
            .bind(&pending_signal.id)
            .bind(ordinal)
            .execute(&mut *tx)
            .await?;
            let claimed = sqlx::query(
                "UPDATE thread_signals SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'pending'",
            )
            .bind(&now)
            .bind(&pending_signal.id)
            .execute(&mut *tx)
            .await?;
            if claimed.rows_affected() != 1 {
                return Err(format!(
                    "Thread Signal '{}' changed concurrently during Activation claim",
                    pending_signal.id
                )
                .into());
            }
        }
        tx.commit().await?;
        if advances_clock {
            tracing::debug!(
                context_id = %thread.context_id,
                activation_id = %activation.id,
                signal_count = pending.len(),
            event_code = "memory.sqlite.cognitive_clock.advanced",
            "Advanced the cognitive-activity clock with the unique Signal batch"
            );
        }
        self.get_thread_activation(&activation.id).await
    }

    async fn list_context_thread_signals(
        &self,
        context_id: &str,
        status: Option<ThreadSignalStatus>,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if let Some(status) = status {
            sqlx::query(
                r#"SELECT signals.* FROM thread_signals signals
                   JOIN threads threads ON threads.id = signals.thread_id
                   WHERE threads.context_id = ? AND signals.status = ?
                   ORDER BY signals.sequence, signals.id"#,
            )
            .bind(context_id)
            .bind(status.as_str())
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                r#"SELECT signals.* FROM thread_signals signals
                   JOIN threads threads ON threads.id = signals.thread_id
                   WHERE threads.context_id = ?
                   ORDER BY signals.sequence, signals.id"#,
            )
            .bind(context_id)
            .fetch_all(&self.pool)
            .await?
        };
        rows.iter().map(thread_signal_from_row).collect()
    }

    async fn list_context_thread_signals_bounded(
        &self,
        context_id: &str,
        status: Option<ThreadSignalStatus>,
        limit: usize,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT signals.* FROM thread_signals signals INNER JOIN threads ON threads.id = signals.thread_id WHERE threads.context_id = ",
        );
        query.push_bind(context_id);
        if let Some(status) = status {
            query
                .push(" AND signals.status = ")
                .push_bind(status.as_str());
        }
        query
            .push(" ORDER BY signals.sequence, signals.id LIMIT ")
            .push_bind(i64::try_from(limit)?);
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(thread_signal_from_row)
            .collect()
    }

    async fn count_context_activation_authority(
        &self,
        context_id: &str,
    ) -> Result<ActivationContextCounts, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            r#"SELECT
                 (SELECT COUNT(*) FROM thread_signals signals
                  INNER JOIN threads ON threads.id = signals.thread_id
                  WHERE threads.context_id = ? AND signals.status = 'pending') AS pending_signals,
                 (SELECT COUNT(*) FROM thread_activations
                  WHERE context_id = ? AND status = 'queued') AS queued_activations,
                 (SELECT COUNT(*) FROM thread_activations
                  WHERE context_id = ? AND status = 'running') AS running_activations"#,
        )
        .bind(context_id)
        .bind(context_id)
        .bind(context_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(ActivationContextCounts {
            pending_signals: usize::try_from(row.get::<i64, _>("pending_signals"))?,
            queued_activations: usize::try_from(row.get::<i64, _>("queued_activations"))?,
            running_activations: usize::try_from(row.get::<i64, _>("running_activations"))?,
        })
    }

    async fn has_active_thread_activation_for_session(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        Ok(sqlx::query_scalar::<_, i64>(
            r#"SELECT EXISTS(
                 SELECT 1 FROM thread_activations
                 WHERE context_id = ? AND session_id = ?
                   AND status IN ('queued', 'running')
               )"#,
        )
        .bind(context_id)
        .bind(session_id)
        .fetch_one(&self.pool)
        .await?
            != 0)
    }

    async fn list_runnable_pending_thread_signals(
        &self,
        limit: usize,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = i64::try_from(limit)
            .map_err(|_| "Thread Signal recovery limit 超出 SQLite INTEGER 范围")?;
        let rows = sqlx::query(
            r#"SELECT signals.*
               FROM thread_signals signals
               JOIN threads thread ON thread.id = signals.thread_id
               WHERE signals.status = 'pending'
                 AND signals.thread_generation = thread.generation
                 AND thread.status = 'open'
                 AND thread.control_state = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies q
                   WHERE q.owner_kind='thread' AND q.owner_id=thread.id AND q.owner_generation=thread.generation
                     AND q.dependency_kind='user_input' AND q.status='pending' AND q.required=1
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies q JOIN scheduler_dependencies g
                     ON g.dependency_id=q.dependency_id AND g.dependency_kind='user_input' AND g.owner_kind='objective'
                   JOIN objectives o ON o.id=g.owner_id AND o.generation=g.owner_generation
                   WHERE q.owner_kind='thread' AND q.owner_id=thread.id AND q.owner_generation=thread.generation
                     AND q.dependency_kind='user_input' AND q.status='satisfied' AND g.status='pending'
                     AND json_extract(g.metadata_json,'$.accepted_answer_event_id')=q.satisfied_by_event_id
                     AND (signals.event_id<>q.satisfied_by_event_id OR o.active_evaluation_id IS NOT NULL OR EXISTS(SELECT 1 FROM scheduler_dependencies other_wait WHERE other_wait.owner_kind=g.owner_kind AND other_wait.owner_id=g.owner_id AND other_wait.owner_generation=g.owner_generation AND other_wait.required=1 AND other_wait.status='pending' AND other_wait.id<>g.id))
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM scheduler_dependencies g
                   WHERE thread.kind='execution' AND thread.supervisor_kind='objective'
                     AND thread.origin_evaluation_id IS NULL AND thread.parent_thread_id IS NULL
                     AND g.owner_kind='objective' AND g.owner_id=thread.supervisor_id AND g.owner_generation=thread.supervision_generation
                     AND g.dependency_kind='user_input' AND g.status='pending' AND g.required=1
                     AND json_extract(g.metadata_json,'$.source')='request_user_input'
                     AND (COALESCE(json_extract(g.metadata_json,'$.accepted_answer_event_id'),'')<>signals.event_id OR COALESCE(json_extract(g.metadata_json,'$.thread_id'),'')<>thread.id)
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM objectives o
                   WHERE signals.kind = 'chat/steering'
                     AND thread.kind = 'execution' AND thread.supervisor_kind = 'objective'
                     AND thread.origin_evaluation_id IS NULL AND thread.supervisor_id = o.id
                     AND thread.supervision_generation = o.generation
                     AND thread.agent_id = o.agent_id AND thread.context_id = o.context_id
                     AND thread.session_id = o.coordinator_session_id
                     AND o.status = 'active' AND o.active_evaluation_id IS NOT NULL
                     AND (o.evaluation_lease_expires_at IS NULL OR o.evaluation_lease_expires_at > ?)
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM thread_activations activation
                   WHERE activation.root_turn_id = thread.root_turn_id
                     AND activation.generation = thread.generation
                     AND activation.status IN ('queued', 'running')
                 )
               ORDER BY signals.sequence, signals.id
               LIMIT ?"#,
        )
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_signal_from_row).collect()
    }

    async fn list_context_thread_signals_for_threads(
        &self,
        context_id: &str,
        thread_ids: &[String],
        status: Option<ThreadSignalStatus>,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT signals.* FROM thread_signals signals JOIN threads ON threads.id = signals.thread_id WHERE threads.context_id = ",
        );
        query
            .push_bind(context_id)
            .push(" AND signals.thread_id IN (");
        {
            let mut values = query.separated(", ");
            for thread_id in thread_ids {
                values.push_bind(thread_id);
            }
        }
        query.push(")");
        if let Some(status) = status {
            query
                .push(" AND signals.status = ")
                .push_bind(status.as_str());
        }
        query.push(" ORDER BY signals.sequence, signals.id");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(thread_signal_from_row).collect()
    }

    async fn thread_signal_for_event(
        &self,
        context_id: &str,
        event_id: &str,
    ) -> Result<Option<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query("SELECT signals.* FROM thread_signals signals JOIN threads ON threads.id = signals.thread_id WHERE signals.event_id = ? AND threads.context_id = ?")
            .bind(event_id).bind(context_id).fetch_optional(&self.pool).await?
            .as_ref().map(thread_signal_from_row).transpose()
    }

    async fn list_annotation_revision_signals(
        &self,
        context_id: &str,
        thread_ids: &[String],
        event_ids: &[String],
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if thread_ids.is_empty() || event_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT signals.* FROM thread_signals signals JOIN threads ON threads.id = signals.thread_id WHERE threads.context_id = "
        );
        query
            .push_bind(context_id)
            .push(" AND signals.thread_id IN (");
        let mut values = query.separated(", ");
        for id in thread_ids.iter().take(2_000) {
            values.push_bind(id);
        }
        query.push(") AND signals.event_id IN (");
        let mut values = query.separated(", ");
        for id in event_ids.iter().take(256) {
            values.push_bind(id);
        }
        query.push(") ORDER BY signals.sequence, signals.id");
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(thread_signal_from_row)
            .collect()
    }

    async fn list_activation_signals(
        &self,
        activation_id: &str,
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT signals.* FROM activation_signals links
               JOIN thread_signals signals ON signals.id = links.signal_id
               WHERE links.activation_id = ? ORDER BY links.ordinal"#,
        )
        .bind(activation_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_signal_from_row).collect()
    }

    async fn list_activation_signals_for_activations(
        &self,
        activation_ids: &[String],
    ) -> Result<Vec<(String, ThreadSignalRecord)>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for ids in activation_ids.chunks(64) {
            if ids.is_empty() {
                continue;
            }
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
            for (index, id) in ids.iter().enumerate() {
                if index > 0 {
                    query.push(" UNION ALL ");
                }
                query.push("SELECT * FROM (SELECT l.activation_id AS link_activation_id,s.* FROM activation_signals l CROSS JOIN thread_signals s WHERE s.id=l.signal_id AND l.activation_id=").push_bind(id).push(" ORDER BY l.ordinal DESC,l.signal_id DESC LIMIT 64) signal_head");
            }
            for row in query.build().fetch_all(&self.pool).await? {
                records.push((
                    row.try_get("link_activation_id")?,
                    thread_signal_from_row(&row)?,
                ));
            }
        }
        Ok(records)
    }

    async fn bind_activation_input_signals(
        &self,
        activation_id: &str,
        event_ids: &[String],
    ) -> Result<Vec<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if event_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut event_ids = event_ids.to_vec();
        event_ids.sort();
        event_ids.dedup();
        let mut existing_query = QueryBuilder::<sqlx::Sqlite>::new(
            r#"SELECT signals.*
               FROM thread_activations activation
               JOIN threads thread
                 ON thread.root_turn_id = activation.root_turn_id
                AND thread.generation = activation.generation
               JOIN activation_signals links ON links.activation_id = activation.id
               JOIN thread_signals signals ON signals.id = links.signal_id
               WHERE activation.id = "#,
        );
        existing_query
            .push_bind(activation_id)
            .push(" AND activation.status = 'running' AND signals.status = 'claimed' AND signals.event_id IN (");
        {
            let mut values = existing_query.separated(", ");
            for event_id in &event_ids {
                values.push_bind(event_id);
            }
        }
        existing_query.push(") ORDER BY links.ordinal");
        let already_bound = existing_query.build().fetch_all(&self.pool).await?;
        if already_bound.len() == event_ids.len() {
            return already_bound.iter().map(thread_signal_from_row).collect();
        }
        let mut contention_retries = 0u64;
        let mut retry_delay = std::time::Duration::from_millis(25);
        loop {
            match self
                .bind_activation_input_signals_once(activation_id, &event_ids)
                .await
            {
                Ok(signals) => return Ok(signals),
                Err(error) if is_transient_storage_contention(error.as_ref()) => {
                    contention_retries = contention_retries.saturating_add(1);
                    if contention_retries == 1 || contention_retries.is_power_of_two() {
                        tracing::warn!(
                            activation_id,
                            contention_retries,
                            delay_ms = retry_delay.as_millis(),
                            error = %error,
                            event_code = "memory.sqlite.activation_signal.store_slot_waiting",
                            "Activation Signal binding is waiting for a SQLite write slot; retaining and retrying the same ownership transaction"
                        );
                    }
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(std::time::Duration::from_secs(1));
                }
                Err(error) => return Err(error),
            }
        }
    }
    async fn next_pending_thread_signal(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadSignalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        sqlx::query(
            r#"SELECT signals.* FROM thread_signals signals
               JOIN threads thread ON thread.id = signals.thread_id
               WHERE signals.thread_id = ? AND signals.status = 'pending'
                 AND signals.thread_generation = thread.generation
               ORDER BY signals.sequence, signals.id LIMIT 1"#,
        )
        .bind(thread_id)
        .fetch_optional(&self.pool)
        .await?
        .as_ref()
        .map(thread_signal_from_row)
        .transpose()
    }

    async fn ensure_thread_activation(
        &self,
        activation: NewThreadActivation,
    ) -> Result<ThreadActivationRecord, Box<dyn std::error::Error + Send + Sync>> {
        let trigger_sequence = i64::try_from(activation.trigger_sequence)
            .map_err(|_| "Thread Activation trigger sequence 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT OR IGNORE INTO thread_activations
               (id, revision, generation, agent_id, context_id, session_id, initiating_principal_id, trigger_event_id,
                trigger_sequence, trigger_kind, parent_activation_id, root_turn_id,
                admission_rank, status, created_at, updated_at)
               VALUES (?, 1, (SELECT generation FROM threads WHERE root_turn_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 COALESCE((SELECT CASE
                   WHEN event.type IN ('user_message', 'session_message') THEN 0
                   WHEN ? = 'chat/thread_completion_ready' THEN 1
                   WHEN event.objective_id IS NOT NULL
                     OR json_type(event.payload, '$.objective_evaluation_id') IS NOT NULL
                     OR substr(event.topic, 1, 10) = 'objective/' THEN 2
                   WHEN json_extract(event.payload, '$.runtime_maintenance') = 1
                     OR event.topic IN ('runtime/context_maintenance', 'chat/context_maintenance') THEN 4
                   ELSE 3 END
                 FROM events AS event WHERE event.id = ?), 3),
                 'queued', ?, ?)"#,
        )
        .bind(&activation.id)
        .bind(&activation.root_turn_id)
        .bind(&activation.agent_id)
        .bind(&activation.context_id)
        .bind(&activation.session_id)
        .bind(&activation.initiating_principal_id)
        .bind(&activation.trigger_event_id)
        .bind(trigger_sequence)
        .bind(&activation.trigger_kind)
        .bind(&activation.parent_activation_id)
        .bind(&activation.root_turn_id)
        .bind(&activation.trigger_kind)
        .bind(&activation.trigger_event_id)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        let row = sqlx::query("SELECT * FROM thread_activations WHERE trigger_event_id = ?")
            .bind(&activation.trigger_event_id)
            .fetch_one(&self.pool)
            .await?;
        let mut existing = thread_activation_from_row(&row)?;
        if existing.initiating_principal_id.is_none()
            && activation.initiating_principal_id.is_some()
        {
            sqlx::query(
                "UPDATE thread_activations SET initiating_principal_id = ? WHERE id = ? AND initiating_principal_id IS NULL",
            )
            .bind(&activation.initiating_principal_id)
            .bind(&existing.id)
            .execute(&self.pool)
            .await?;
            existing.initiating_principal_id = self
                .get_thread_activation(&existing.id)
                .await?
                .and_then(|record| record.initiating_principal_id);
        }
        if existing.context_id != activation.context_id
            || existing.session_id != activation.session_id
            || existing.root_turn_id != activation.root_turn_id
            || (activation.initiating_principal_id.is_some()
                && existing.initiating_principal_id != activation.initiating_principal_id)
        {
            return Err(format!(
                "Trigger Event '{}' 已被不同 Thread Activation 占用",
                activation.trigger_event_id
            )
            .into());
        }
        Ok(existing)
    }

    async fn get_thread_activation(
        &self,
        id: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query("SELECT * FROM thread_activations WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(thread_activation_from_row).transpose()
    }

    async fn bind_thread_activation_model(
        &self,
        id: &str,
        model_alias: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let model_alias = model_alias.trim();
        if model_alias.is_empty() {
            return Err("Activation model alias 不能为空".into());
        }
        sqlx::query(
            "UPDATE thread_activations SET model_alias = ?, updated_at = ? WHERE id = ? AND model_alias IS NULL",
        )
        .bind(model_alias)
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(id)
        .execute(&self.pool)
        .await?;
        self.get_thread_activation(id).await
    }

    async fn bind_thread_activation_reasoning_effort(
        &self,
        id: &str,
        reasoning_effort: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let reasoning_effort = reasoning_effort.trim();
        if reasoning_effort.is_empty() {
            return Err("Activation reasoning effort must not be empty".into());
        }
        sqlx::query(
            "UPDATE thread_activations SET reasoning_effort = ?, updated_at = ? WHERE id = ? AND reasoning_effort IS NULL",
        )
        .bind(reasoning_effort)
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(id)
        .execute(&self.pool)
        .await?;
        self.get_thread_activation(id).await
    }

    async fn bind_thread_activation_request_policy(
        &self,
        id: &str,
        model_alias: &str,
        reasoning_effort: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let model_alias = model_alias.trim();
        let reasoning_effort = reasoning_effort.trim();
        if model_alias.is_empty() {
            return Err("Activation model alias 不能为空".into());
        }
        if reasoning_effort.is_empty() {
            return Err("Activation reasoning effort must not be empty".into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            r#"UPDATE thread_activations
               SET model_alias = COALESCE(model_alias, ?),
                   reasoning_effort = COALESCE(reasoning_effort, ?),
                   updated_at = ?
               WHERE id = ? AND (model_alias IS NULL OR reasoning_effort IS NULL)"#,
        )
        .bind(model_alias)
        .bind(reasoning_effort)
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query("SELECT * FROM thread_activations WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.commit().await?;
        row.as_ref().map(thread_activation_from_row).transpose()
    }

    async fn list_thread_activations_by_ids(
        &self,
        context_id: &str,
        activation_ids: &[String],
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let mut records = Vec::new();
        for activation_ids in activation_ids.chunks(500) {
            let mut query = QueryBuilder::<sqlx::Sqlite>::new(
                "SELECT * FROM thread_activations WHERE context_id = ",
            );
            query.push_bind(context_id).push(" AND id IN (");
            {
                let mut values = query.separated(", ");
                for activation_id in activation_ids {
                    values.push_bind(activation_id);
                }
            }
            query.push(") ORDER BY created_at, id");
            records.extend(
                query
                    .build()
                    .fetch_all(&self.pool)
                    .await?
                    .iter()
                    .map(thread_activation_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        records.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records)
    }

    async fn active_attempt_page(
        &self,
        context: &str,
        session: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::product_page::ActiveAttemptRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        use crate::memory::product_page::*;
        let page = ReadPage::new(
            serde_json::to_string(&("attempts", context, session))?,
            cursor.map(str::to_owned),
            limit,
        );
        let mut query = attempt_query!(sqlx::Sqlite, context, session, &page)?;
        let records = query
            .build()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .enumerate()
            .map(|(i, row)| -> Result<_, Error> {
                let size = row.try_get::<Option<i64>, _>("payload_bytes")?.unwrap_or(0);
                if i < limit && size > 16384 {
                    return Err(
                        "active model state exceeds metadata byte budget; inspect its exact Event"
                            .into(),
                    );
                }
                Ok(ActiveAttemptRecord {
                    id: row.try_get("id")?,
                    created_at: row.try_get("created_at")?,
                    timestamp: row.try_get("timestamp")?,
                    payload: row
                        .try_get::<Option<String>, _>("payload")?
                        .map(|raw| serde_json::from_str(&raw))
                        .transpose()?,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        page.finish(records, |row| (row.created_at.clone(), row.id.clone()))
    }

    async fn thread_generation_activation_page(
        &self,
        context: &str,
        root: &str,
        generation: u64,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<ThreadActivationRecord>,
        crate::memory::product_page::Error,
    > {
        use crate::memory::product_page::*;
        let page = ReadPage::new(
            serde_json::to_string(&("generation", context, root, generation))?,
            cursor.map(str::to_owned),
            limit,
        );
        let mut q = generation_query!(sqlx::Sqlite, context, root, generation, &page)?;
        let rows = q.build().fetch_all(&self.pool).await?;
        let coordinates = rows
            .iter()
            .map(|row| {
                (
                    row.get::<String, _>("id"),
                    row.get::<String, _>("created_at"),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        let records = rows
            .iter()
            .map(thread_activation_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        page.finish(records, |row| {
            (coordinates[&row.id].clone(), row.id.clone())
        })
    }

    async fn active_activation_page(
        &self,
        context: &str,
        session: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<ThreadActivationRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        use crate::memory::product_page::*;
        let page = ReadPage::new(
            serde_json::to_string(&("activations", context, session))?,
            cursor.map(str::to_owned),
            limit,
        );
        let mut query = active_query!(sqlx::Sqlite, context, session, &page)?;
        let rows = query.build().fetch_all(&self.pool).await?;
        let coordinates = rows
            .iter()
            .map(|row| {
                (
                    row.get::<String, _>("id"),
                    row.get::<String, _>("created_at"),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        let records = rows
            .iter()
            .map(thread_activation_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        page.finish(records, |row| {
            (coordinates[&row.id].clone(), row.id.clone())
        })
    }

    async fn list_context_thread_activations(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if include_terminal {
            sqlx::query(
                "SELECT * FROM thread_activations WHERE context_id = ? ORDER BY created_at, id",
            )
            .bind(context_id)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT * FROM thread_activations WHERE context_id = ? AND status IN ('queued', 'running') ORDER BY created_at, id",
            )
            .bind(context_id)
            .fetch_all(&self.pool)
            .await?
        };
        rows.iter().map(thread_activation_from_row).collect()
    }

    async fn list_recent_terminal_thread_activations(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit =
            i64::try_from(limit).map_err(|_| "Activation 查询上限超出 SQLite INTEGER 范围")?;
        let rows = sqlx::query(
            r#"SELECT * FROM thread_activations
               WHERE context_id = ? AND status IN ('completed', 'cancelled', 'failed')
               ORDER BY updated_at DESC, id
               LIMIT ?"#,
        )
        .bind(context_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_activation_from_row).collect()
    }

    async fn list_thread_activations_by_root(
        &self,
        context_id: &str,
        root_turn_id: &str,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT * FROM thread_activations
               WHERE context_id = ? AND root_turn_id = ?
               ORDER BY created_at, id"#,
        )
        .bind(context_id)
        .bind(root_turn_id)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_activation_from_row).collect()
    }

    async fn get_first_thread_activation_by_root(
        &self,
        context_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            r#"SELECT * FROM thread_activations
               WHERE context_id = ? AND root_turn_id = ?
               ORDER BY created_at, id
               LIMIT 1"#,
        )
        .bind(context_id)
        .bind(root_turn_id)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(thread_activation_from_row).transpose()
    }

    async fn list_thread_activations_by_roots(
        &self,
        context_id: &str,
        root_turn_ids: &[String],
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if root_turn_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT * FROM thread_activations WHERE context_id = ",
        );
        query.push_bind(context_id).push(" AND root_turn_id IN (");
        {
            let mut values = query.separated(", ");
            for root_turn_id in root_turn_ids {
                values.push_bind(root_turn_id);
            }
        }
        query.push(") ORDER BY created_at, id");
        let rows = query.build().fetch_all(&self.pool).await?;
        rows.iter().map(thread_activation_from_row).collect()
    }

    async fn list_scheduler_thread_activations_by_roots(
        &self,
        context_id: &str,
        root_turn_ids: &[String],
        terminal_limit_per_root: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if root_turn_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut records = Vec::new();
        // Every branch seeks one root's live range or newest terminal range.
        // Never rank/materialize that root's lifetime before applying its cap.
        for roots in root_turn_ids.chunks(64) {
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT * FROM (");
            let mut first = true;
            for root in roots {
                for terminal in [false, true] {
                    if terminal && terminal_limit_per_root == 0 {
                        continue;
                    }
                    if !first {
                        query.push(" UNION ALL ");
                    }
                    first = false;
                    query
                        .push("SELECT * FROM (SELECT * FROM thread_activations WHERE context_id=")
                        .push_bind(context_id)
                        .push(" AND root_turn_id=")
                        .push_bind(root);
                    query.push(if terminal {" AND status IN ('completed','cancelled','failed') ORDER BY updated_at DESC,id DESC LIMIT "}else{" AND status IN ('queued','running') ORDER BY created_at,id LIMIT "});
                    query
                        .push_bind(if terminal {
                            terminal_limit_per_root.min(200) as i64
                        } else {
                            201
                        })
                        .push(") root_page");
                }
            }
            query.push(") selected ORDER BY created_at,id");
            let rows = query.build().fetch_all(&self.pool).await?;
            records.extend(
                rows.iter()
                    .map(thread_activation_from_row)
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        Ok(records)
    }

    async fn list_active_thread_activations(
        &self,
        limit: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit =
            i64::try_from(limit).map_err(|_| "Activation 查询上限超出 SQLite INTEGER 范围")?;
        let rows = sqlx::query(
            r#"SELECT *
               FROM thread_activations
               WHERE status IN ('queued', 'running')
               ORDER BY updated_at DESC, id
               LIMIT ?"#,
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(thread_activation_from_row).collect()
    }

    async fn list_active_thread_activations_for_contexts(
        &self,
        context_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ThreadActivationRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if context_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::new(
            "SELECT * FROM thread_activations WHERE status IN ('queued', 'running') AND context_id IN (",
        );
        let mut separated = query.separated(", ");
        for context_id in context_ids {
            separated.push_bind(context_id);
        }
        separated.push_unseparated(") ORDER BY updated_at DESC, id LIMIT ");
        query.push_bind(i64::try_from(limit)?);
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(thread_activation_from_row)
            .collect()
    }

    async fn list_queued_thread_activations_for_admission(
        &self,
        limit: usize,
        dialogue_delivery_reserved_queue_slots: usize,
        aging_promotion_interval_ms: u64,
    ) -> Result<
        Vec<(ThreadActivationRecord, crate::admission::AdmissionClass)>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let candidate_limit = i64::try_from(limit.saturating_mul(4).max(32))
            .map_err(|_| "Activation admission 候选窗口超出 SQLite INTEGER 范围")?;
        let limit = i64::try_from(limit)
            .map_err(|_| "Activation admission 查询上限超出 SQLite INTEGER 范围")?;
        let reserved_queue_slots =
            dialogue_delivery_reserved_queue_slots.min((limit as usize).saturating_sub(1));
        let general_limit =
            limit.saturating_sub(i64::try_from(reserved_queue_slots).unwrap_or(i64::MAX));
        let aging_promotion_interval_ms = aging_promotion_interval_ms.max(1) as f64;
        // Read a bounded oldest slice from every materialized class. The
        // oversampling absorbs dialogue rows temporarily blocked by their
        // per-Session lane without letting total DB work depend on the full
        // durable queue size.
        let rows = sqlx::query(
            r#"WITH raw_candidates AS (
                 SELECT * FROM (
                   SELECT * FROM thread_activations
                   WHERE status = 'queued' AND admission_rank = 0
                     AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w
                                     WHERE w.activation_id = thread_activations.id)
                   ORDER BY created_at, id LIMIT ?
                 )
                 UNION ALL SELECT * FROM (
                   SELECT * FROM thread_activations
                   WHERE status = 'queued' AND admission_rank = 1
                     AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w
                                     WHERE w.activation_id = thread_activations.id)
                   ORDER BY created_at, id LIMIT ?
                 )
                 UNION ALL SELECT * FROM (
                   SELECT * FROM thread_activations
                   WHERE status = 'queued' AND admission_rank = 2
                     AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w
                                     WHERE w.activation_id = thread_activations.id)
                   ORDER BY created_at, id LIMIT ?
                 )
                 UNION ALL SELECT * FROM (
                   SELECT * FROM thread_activations
                   WHERE status = 'queued' AND admission_rank = 3
                     AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w
                                     WHERE w.activation_id = thread_activations.id)
                   ORDER BY created_at, id LIMIT ?
                 )
                 UNION ALL SELECT * FROM (
                   SELECT * FROM thread_activations
                   WHERE status = 'queued' AND admission_rank = 4
                     AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w
                                     WHERE w.activation_id = thread_activations.id)
                   ORDER BY created_at, id LIMIT ?
                 )
               ), eligible AS (
                 SELECT activations.*
                 FROM raw_candidates activations
                 JOIN threads ON threads.root_turn_id = activations.root_turn_id
                 LEFT JOIN events root_event ON root_event.id = threads.root_turn_id
                 WHERE threads.executor_kind != 'artifact_transfer'
                   AND NOT EXISTS (
                     SELECT 1 FROM threads predecessor
                     WHERE predecessor.id = json_extract(root_event.payload, '$.after_thread_id')
                       AND (
                         predecessor.status = 'open'
                         OR predecessor.delivery_status IN ('pending', 'deferred')
                       )
                   )
                   AND (
                     threads.kind != 'dialogue_turn'
                     OR COALESCE(json_extract(root_event.payload, '$.dispatch_mode'), '') = 'parallel'
                     OR (
                       NOT EXISTS (
                         SELECT 1
                         FROM thread_activations running
                         JOIN threads running_thread
                           ON running_thread.root_turn_id = running.root_turn_id
                          AND running_thread.generation = running.generation
                         WHERE running.session_id = activations.session_id
                           AND (
                             running.status = 'running'
                             OR (
                               running.status = 'completed'
                               AND running_thread.status = 'open'
                               AND EXISTS (
                                 SELECT 1 FROM thread_signals handoff
                                 WHERE handoff.thread_id = running_thread.id
                                   AND handoff.thread_generation = running_thread.generation
                                   AND handoff.status = 'pending'
                                   AND handoff.parent_activation_id = running.id
                               )
                             )
                           )
                           AND running.dialogue_lane_released_at IS NULL
                           AND running.id != activations.id
                           AND running.root_turn_id != activations.root_turn_id
                            AND running_thread.kind = 'dialogue_turn'
                            AND COALESCE(
                              json_extract((SELECT payload FROM events WHERE id = running_thread.root_turn_id), '$.dispatch_mode'),
                              ''
                            ) != 'parallel'
                       )
                       AND NOT EXISTS (
                         SELECT 1
                         FROM thread_activations older
                         JOIN threads older_thread
                           ON older_thread.root_turn_id = older.root_turn_id
                          AND older_thread.generation = older.generation
                         WHERE older.session_id = activations.session_id
                           AND older.status = 'queued'
                           AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w WHERE w.activation_id = older.id)
                           AND older.id != activations.id
                           AND older_thread.kind = 'dialogue_turn'
                           AND COALESCE(
                             json_extract((SELECT payload FROM events WHERE id = older_thread.root_turn_id), '$.dispatch_mode'),
                             ''
                           ) != 'parallel'
                           AND NOT EXISTS (
                             SELECT 1 FROM threads predecessor
                             WHERE predecessor.id = json_extract(
                               (SELECT payload FROM events WHERE id = older_thread.root_turn_id),
                               '$.after_thread_id'
                             )
                               AND (predecessor.status = 'open'
                                    OR predecessor.delivery_status IN ('pending', 'deferred'))
                           )
                           AND (
                             CASE WHEN older.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                               < CASE WHEN activations.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                             OR (
                               CASE WHEN older.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                                 = CASE WHEN activations.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                               AND (
                                 older.trigger_sequence < activations.trigger_sequence
                                 OR (
                                   older.trigger_sequence = activations.trigger_sequence
                                   AND older.id < activations.id
                                 )
                               )
                             )
                           )
                       )
                     )
                   )
               ), aged AS (
                 SELECT eligible.*,
                        MAX(
                          0,
                          admission_rank - CAST(
                            MAX(
                              0.0,
                              (julianday('now') - julianday(created_at)) * 86400000.0
                            ) / ? AS INTEGER
                          )
                        ) AS effective_rank
                 FROM eligible
               ), reserved_candidates AS (
                 SELECT * FROM aged
                 WHERE admission_rank IN (0, 1)
                 ORDER BY effective_rank, created_at, id
                 LIMIT ?
               ), general_candidates AS (
                 SELECT * FROM aged
                 WHERE admission_rank NOT IN (0, 1)
                 ORDER BY effective_rank, created_at, id
                 LIMIT ?
               ), candidates AS (
                 SELECT * FROM reserved_candidates
                 UNION ALL
                 SELECT * FROM general_candidates
               )
               SELECT * FROM candidates
               ORDER BY effective_rank, created_at, id
               LIMIT ?"#,
        )
        .bind(candidate_limit)
        .bind(candidate_limit)
        .bind(candidate_limit)
        .bind(candidate_limit)
        .bind(candidate_limit)
        .bind(aging_promotion_interval_ms)
        // Reserved work may use any slot, so keep up to the total window. The
        // general candidate set is the one capped to preserve reserved room.
        .bind(limit)
        .bind(general_limit)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                let activation = thread_activation_from_row(row)?;
                let class = match row.get::<i64, _>("admission_rank") {
                    0 => crate::admission::AdmissionClass::InteractiveControl,
                    1 => crate::admission::AdmissionClass::Delivery,
                    2 => crate::admission::AdmissionClass::Objective,
                    3 => crate::admission::AdmissionClass::ScheduledBackground,
                    4 => crate::admission::AdmissionClass::Maintenance,
                    rank => {
                        return Err(
                            format!("SQLite 返回未知 Activation admission rank {rank}").into()
                        )
                    }
                };
                Ok((activation, class))
            })
            .collect()
    }

    async fn dialogue_turn_activation_runnable(
        &self,
        activation_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let runnable = sqlx::query_scalar::<_, i64>(
            r#"SELECT CASE
                 WHEN EXISTS (SELECT 1 FROM activation_pending_approval_waits w WHERE w.activation_id = candidate.id) THEN 0
                 WHEN candidate_thread.kind != 'dialogue_turn' THEN 1
                 WHEN COALESCE(json_extract(root_event.payload, '$.dispatch_mode'), '') = 'parallel' THEN 1
                 WHEN EXISTS (
                   SELECT 1 FROM threads predecessor
                   WHERE predecessor.id = json_extract(root_event.payload, '$.after_thread_id')
                     AND (
                       predecessor.status = 'open'
                       OR predecessor.delivery_status IN ('pending', 'deferred')
                     )
                 ) THEN 0
                 WHEN EXISTS (
                   SELECT 1
                   FROM thread_activations running
                   JOIN threads running_thread
                     ON running_thread.root_turn_id = running.root_turn_id
                    AND running_thread.generation = running.generation
                   WHERE running.session_id = candidate.session_id
                     AND (
                       running.status = 'running'
                       OR (
                         running.status = 'completed'
                         AND running_thread.status = 'open'
                         AND EXISTS (
                           SELECT 1 FROM thread_signals handoff
                           WHERE handoff.thread_id = running_thread.id
                             AND handoff.thread_generation = running_thread.generation
                             AND handoff.status = 'pending'
                             AND handoff.parent_activation_id = running.id
                         )
                       )
                     )
                     AND running.dialogue_lane_released_at IS NULL
                     AND running.id != candidate.id
                     AND running.root_turn_id != candidate.root_turn_id
                     AND running_thread.kind = 'dialogue_turn'
                     AND COALESCE(
                       json_extract((SELECT payload FROM events WHERE id = running_thread.root_turn_id), '$.dispatch_mode'),
                       ''
                     ) != 'parallel'
                 ) THEN 0
                 WHEN EXISTS (
                   SELECT 1
                   FROM thread_activations older
                   JOIN threads older_thread
                     ON older_thread.root_turn_id = older.root_turn_id
                    AND older_thread.generation = older.generation
                   WHERE older.session_id = candidate.session_id
                     AND older.status = 'queued'
                     AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w WHERE w.activation_id = older.id)
                     AND older.id != candidate.id
                     AND older_thread.kind = 'dialogue_turn'
                     AND COALESCE(
                       json_extract((SELECT payload FROM events WHERE id = older_thread.root_turn_id), '$.dispatch_mode'),
                       ''
                     ) != 'parallel'
                     AND NOT EXISTS (
                       SELECT 1 FROM threads predecessor
                       WHERE predecessor.id = json_extract(
                         (SELECT payload FROM events WHERE id = older_thread.root_turn_id),
                         '$.after_thread_id'
                       )
                         AND (predecessor.status = 'open'
                              OR predecessor.delivery_status IN ('pending', 'deferred'))
                     )
                     AND (
                       CASE WHEN older.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                         < CASE WHEN candidate.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                       OR (
                         CASE WHEN older.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                           = CASE WHEN candidate.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END
                         AND (
                           older.trigger_sequence < candidate.trigger_sequence
                           OR (
                             older.trigger_sequence = candidate.trigger_sequence
                             AND older.id < candidate.id
                           )
                         )
                       )
                     )
                 ) THEN 0
                 ELSE 1
               END
               FROM thread_activations candidate
               JOIN threads candidate_thread
                 ON candidate_thread.root_turn_id = candidate.root_turn_id
                AND candidate_thread.generation = candidate.generation
               LEFT JOIN events root_event ON root_event.id = candidate_thread.root_turn_id
               WHERE candidate.id = ?"#,
        )
        .bind(activation_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(runnable.map(|value| value != 0).unwrap_or(true))
    }

    async fn release_dialogue_turn_activation(
        &self,
        activation_id: &str,
        released_at: DateTime<Utc>,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let released_at = released_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE thread_activations
               SET dialogue_lane_released_at = ?, revision = revision + 1,
                   updated_at = ?
               WHERE id = ? AND status = 'running'
                 AND dialogue_lane_released_at IS NULL"#,
        )
        .bind(&released_at)
        .bind(&released_at)
        .bind(activation_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    async fn suspend_thread_activation_for_approval(
        &self,
        request: crate::memory::ActivationApprovalWaitRequest,
    ) -> Result<ThreadActivationMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.checkpoint_approval_wait(request).await
    }

    async fn get_thread_activation_approval_wait(
        &self,
        activation_id: &str,
    ) -> Result<
        Option<crate::memory::ActivationApprovalWaitCheckpoint>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        let rows = sqlx::query_as("SELECT approval_id, assistant_call_event_id FROM activation_approval_waits WHERE activation_id = ? ORDER BY approval_id")
            .bind(activation_id).fetch_all(&self.pool).await?;
        let infer_rows = sqlx::query_as("SELECT child_activation_id, assistant_call_event_id FROM activation_approval_infer_waits WHERE activation_id = ? ORDER BY child_activation_id")
            .bind(activation_id).fetch_all(&self.pool).await?;
        crate::memory::activation_approval_wait::checkpoint_from_rows(
            activation_id,
            rows,
            infer_rows,
        )
    }

    async fn update_thread_activation(
        &self,
        id: &str,
        expected_revision: u64,
        status: ThreadActivationStatus,
        claimed_by: Option<&str>,
        lease_expires_at: Option<DateTime<Utc>>,
        context_snapshot_version: Option<u64>,
    ) -> Result<ThreadActivationMutation, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(expected_revision)
            .map_err(|_| "Thread Activation revision 超出 SQLite INTEGER 范围")?;
        let context_snapshot_version = context_snapshot_version
            .map(i64::try_from)
            .transpose()
            .map_err(|_| "Context snapshot version 超出 SQLite INTEGER 范围")?;
        let lease_expires_at =
            lease_expires_at.map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        if status == ThreadActivationStatus::Running {
            // Dialogue admission is a durable Session invariant, not merely
            // an in-process mutex. Acquire SQLite writer ownership before the
            // cross-row check so multiple Runtime processes cannot run two
            // ordinary DialogueTurns for the same Session.
            sqlx::query("UPDATE thread_activations SET revision = revision WHERE id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            let route = sqlx::query(
                r#"SELECT activation.session_id, activation.status, thread.kind,
                          thread.id AS thread_id, thread.generation AS thread_generation,
                          root_event.payload AS root_payload
                   FROM thread_activations activation
                   JOIN threads thread
                     ON thread.root_turn_id = activation.root_turn_id
                    AND thread.generation = activation.generation
                   LEFT JOIN events root_event ON root_event.id = thread.root_turn_id
                   WHERE activation.id = ?"#,
            )
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(route) = route {
                let root_payload = route
                    .get::<Option<String>, _>("root_payload")
                    .map(|payload| serde_json::from_str::<JsonValue>(&payload))
                    .transpose()?
                    .unwrap_or_else(|| serde_json::json!({}));
                let parallel = root_payload
                    .get("dispatch_mode")
                    .and_then(JsonValue::as_str)
                    == Some("parallel");
                let queued_dialogue_turn = route.get::<String, _>("status") == "queued"
                    && route.get::<String, _>("kind") == "dialogue_turn"
                    && !parallel;
                if queued_dialogue_turn {
                    let session_id = route.get::<String, _>("session_id");
                    let blocked_by_follow_up = match root_payload
                        .get("after_thread_id")
                        .and_then(JsonValue::as_str)
                    {
                        Some(predecessor_id) => {
                            sqlx::query_scalar::<_, i64>(
                                r#"SELECT EXISTS(
                                     SELECT 1 FROM threads
                                     WHERE id = ? AND (
                                       status = 'open'
                                       OR delivery_status IN ('pending', 'deferred')
                                     )
                                   )"#,
                            )
                            .bind(predecessor_id)
                            .fetch_one(&mut *tx)
                            .await?
                                != 0
                        }
                        None => false,
                    };
                    let running_other: Option<String> = sqlx::query_scalar(
                        r#"SELECT activation.id
                           FROM thread_activations activation
                           JOIN threads thread
                             ON thread.root_turn_id = activation.root_turn_id
                            AND thread.generation = activation.generation
                           WHERE activation.session_id = ?
                             AND (
                               activation.status = 'running'
                               OR (
                                 activation.status = 'completed'
                                 AND thread.status = 'open'
                                 AND EXISTS (
                                   SELECT 1 FROM thread_signals handoff
                                   WHERE handoff.thread_id = thread.id
                                     AND handoff.thread_generation = thread.generation
                                     AND handoff.status = 'pending'
                                     AND handoff.parent_activation_id = activation.id
                                 )
                               )
                             )
                             AND activation.dialogue_lane_released_at IS NULL
                             AND activation.id != ?
                             AND activation.root_turn_id != (
                               SELECT root_turn_id FROM thread_activations WHERE id = ?
                             )
                             AND thread.kind = 'dialogue_turn'
                             AND COALESCE(
                               json_extract((SELECT payload FROM events WHERE id = thread.root_turn_id), '$.dispatch_mode'),
                               ''
                             ) != 'parallel'
                           LIMIT 1"#,
                    )
                    .bind(&session_id)
                    .bind(id)
                    .bind(id)
                    .fetch_optional(&mut *tx)
                    .await?;
                    // FIFO applies only to dependency-ready turns. A follow-up
                    // waiting for A must not block A's later steering Signal,
                    // whose Activation legitimately has no parent_activation_id.
                    // Keep this predicate aligned with both admission read paths.
                    let oldest_queued: Option<String> = sqlx::query_scalar(
                        r#"SELECT activation.id
                           FROM thread_activations activation
                           JOIN threads thread
                             ON thread.root_turn_id = activation.root_turn_id
                            AND thread.generation = activation.generation
                           WHERE activation.session_id = ?
                             AND activation.status = 'queued'
                             AND NOT EXISTS (SELECT 1 FROM activation_pending_approval_waits w WHERE w.activation_id = activation.id)
                             AND thread.kind = 'dialogue_turn'
                             AND COALESCE(
                               json_extract((SELECT payload FROM events WHERE id = thread.root_turn_id), '$.dispatch_mode'),
                               ''
                             ) != 'parallel'
                             AND NOT EXISTS (
                               SELECT 1 FROM threads predecessor
                               WHERE predecessor.id = json_extract(
                                 (SELECT payload FROM events WHERE id = thread.root_turn_id),
                                 '$.after_thread_id'
                               )
                                 AND (predecessor.status = 'open'
                                      OR predecessor.delivery_status IN ('pending', 'deferred'))
                             )
                           ORDER BY
                             CASE WHEN activation.parent_activation_id IS NOT NULL THEN 0 ELSE 1 END,
                             activation.trigger_sequence,
                             activation.id
                           LIMIT 1"#,
                    )
                    .bind(&session_id)
                    .fetch_optional(&mut *tx)
                    .await?;
                    if blocked_by_follow_up
                        || running_other.is_some()
                        || oldest_queued.as_deref() != Some(id)
                    {
                        tx.commit().await?;
                        return Ok(match self.get_thread_activation(id).await? {
                            Some(current) => ThreadActivationMutation::Conflict { current },
                            None => ThreadActivationMutation::NotFound,
                        });
                    }
                }
            }
        }
        let result = sqlx::query(
            r#"UPDATE thread_activations
               SET revision = revision + 1, status = ?, claimed_by = ?,
                   lease_expires_at = ?,
                   context_snapshot_version = COALESCE(?, context_snapshot_version),
                   updated_at = ?
               WHERE id = ? AND revision = ?
                 AND status IN ('queued', 'running')
                 AND (? <> 'running' OR status = 'queued' OR claimed_by IS ?
                      OR lease_expires_at IS NULL OR lease_expires_at <= ?)
                 AND (? <> 'running' OR NOT EXISTS (
                   SELECT 1 FROM activation_pending_approval_waits w
                   WHERE w.activation_id = thread_activations.id
                 ))"#,
        )
        .bind(thread_activation_status_storage(status))
        .bind(claimed_by)
        .bind(lease_expires_at)
        .bind(context_snapshot_version)
        .bind(&now)
        .bind(id)
        .bind(expected_revision)
        .bind(thread_activation_status_storage(status))
        .bind(claimed_by)
        .bind(&now)
        .bind(thread_activation_status_storage(status))
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 1 {
            if status.is_terminal() {
                if matches!(
                    status,
                    ThreadActivationStatus::Cancelled | ThreadActivationStatus::Failed
                ) {
                    // This Activation, not its whole Thread/Session, lost
                    // execution authority. Close its logical children before
                    // committing the owner fence, even with no live Runtime.
                    sqlx::query("UPDATE action_groups SET revision = revision + 1, status = 'cancelled', updated_at = ?, settled_at = ? WHERE activation_id = ? AND status = 'running'")
                        .bind(&now).bind(&now).bind(id).execute(&mut *tx).await?;
                    sqlx::query("UPDATE plan_executions SET revision = revision + 1, status = 'cancelled', error = 'owning Activation terminated', pending_kind = NULL, pending_id = NULL, claimed_by = NULL, claim_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE activation_id = ? AND status IN ('queued', 'running', 'waiting')")
                        .bind(&now).bind(&now).bind(id).execute(&mut *tx).await?;
                }
                sqlx::query(
                    r#"UPDATE thread_signals
                       SET status = 'acknowledged', acknowledged_at = ?
                       WHERE id IN (
                         SELECT signal_id FROM activation_signals WHERE activation_id = ?
                       ) AND status = 'claimed'"#,
                )
                .bind(&now)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            }
            let row = sqlx::query("SELECT * FROM thread_activations WHERE id = ?")
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
            let updated = thread_activation_from_row(&row)?;
            tx.commit().await?;
            return Ok(ThreadActivationMutation::Updated(updated));
        }
        tx.commit().await?;
        Ok(match self.get_thread_activation(id).await? {
            Some(current) => ThreadActivationMutation::Conflict { current },
            None => ThreadActivationMutation::NotFound,
        })
    }

    async fn append_activation_boundary(
        &self,
        event: &Event,
        claimant: &str,
        wait: Option<&crate::memory::NewRuntimeTimer>,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
        let field = |key: &str| {
            event
                .payload
                .get(key)
                .and_then(|v| v.as_str())
                .ok_or("missing Activation boundary route")
        };
        let generation = event
            .payload
            .get("thread_generation")
            .and_then(|v| v.as_u64())
            .ok_or("missing Activation boundary generation")?;
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        let owner = sqlx::query(
            r#"SELECT a.id FROM thread_activations a
               JOIN threads t ON t.root_turn_id=a.root_turn_id AND t.generation=a.generation
               WHERE a.id=? AND a.claimed_by=? AND a.status='running' AND t.status='open'
                 AND t.id=? AND t.context_id=? AND t.session_id=? AND t.generation=?"#,
        )
        .bind(field("activation_id")?)
        .bind(claimant)
        .bind(field("thread_id")?)
        .bind(field("context_id")?)
        .bind(field("session_id")?)
        .bind(i64::try_from(generation)?)
        .fetch_optional(&mut *tx)
        .await?;
        if owner.is_none() {
            tx.rollback().await?;
            return Ok(None);
        }
        let inserted = append_event_idempotent_in_transaction(&mut tx, event).await?;
        if let Some(timer) = wait {
            timer.validate_wait_boundary(event)?;
            // An exact replay returns its original receipt, even if a later
            // signal already cancelled or replaced this fallback clock.
            if inserted && !Self::write_timer(&mut *tx, timer).await? {
                tx.rollback().await?;
                return Err("Another wait already owns the timer generation".into());
            }
        }
        let sequence = sqlx::query_scalar::<_, i64>("SELECT rowid FROM events WHERE id=?")
            .bind(&event.id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        self.committed_event_hint();
        Ok(Some(u64::try_from(sequence)?))
    }

    async fn commit_activation_outcome(
        &self,
        activation_id: &str,
        event: &Event,
    ) -> Result<ActivationOutcomeCommit, Box<dyn std::error::Error + Send + Sync>> {
        self.commit_activation_outcome_with_claim(activation_id, event, None)
            .await
    }

    async fn commit_activation_outcome_with_claim(
        &self,
        activation_id: &str,
        event: &Event,
        expected_claimant: Option<&str>,
    ) -> Result<ActivationOutcomeCommit, Box<dyn std::error::Error + Send + Sync>> {
        let session_id = event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("Evaluation outcome Event 缺少 session_id")?;
        let disposition = event
            .payload
            .get("disposition")
            .and_then(JsonValue::as_str)
            .unwrap_or("deliver");
        if disposition == crate::user_input::DISPOSITION {
            return self
                .commit_user_input_request(activation_id, event, expected_claimant)
                .await;
        }
        let root_turn_id = event
            .payload
            .get("root_turn_id")
            .and_then(JsonValue::as_str)
            .ok_or("Evaluation outcome Event 缺少 root_turn_id")?;
        let thread_id = event
            .payload
            .get("thread_id")
            .and_then(JsonValue::as_str)
            .ok_or("Evaluation outcome Event 缺少 thread_id")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        // Serialize idempotency checks with competing outcome commits. SQLite
        // transactions are deferred by default; without taking the writer
        // slot first, two callers can both observe a running Activation and a
        // missing outcome before one of them appends the globally unique Event.
        sqlx::query("UPDATE threads SET revision = revision WHERE id = ?")
            .bind(thread_id)
            .execute(&mut *tx)
            .await?;
        if event.payload.contains_key("io_message") {
            let principal = event
                .payload
                .get("principal_id")
                .and_then(JsonValue::as_str)
                .ok_or("Typed output has no initiating Principal")?;
            let authorized: i64 = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM session_principal_bindings b JOIN sessions s ON s.id=b.session_id WHERE b.session_id=? AND b.principal_id=? AND b.unbound_at IS NULL AND s.status <> 'archived')")
                .bind(session_id).bind(principal).fetch_one(&mut *tx).await?;
            if authorized == 0 {
                return Err("Typed delivery revoked before commit".into());
            }
        }
        let activation_route = sqlx::query(
            r#"SELECT activation.generation AS activation_generation,
                      activation.status AS activation_status,
                      activation.claimed_by AS activation_claimant,
                      thread.generation AS thread_generation,
                      thread.parent_thread_id AS parent_thread_id,
                      thread.thread_group_id AS thread_group_id,
                      thread.completion_contract_json AS completion_contract_json,
                      thread.kind AS thread_kind,
                      thread.supervisor_kind AS supervisor_kind,
                      thread.supervisor_id AS supervisor_id,
                      thread.origin_evaluation_id AS origin_evaluation_id
               FROM thread_activations activation
               JOIN threads thread ON thread.root_turn_id = activation.root_turn_id
               WHERE activation.id = ? AND thread.id = ?"#,
        )
        .bind(activation_id)
        .bind(thread_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| {
            format!(
                "Activation '{}' 或其 Thread '{}' 不存在",
                activation_id, thread_id
            )
        })?;
        let activation_generation: i64 = activation_route.get("activation_generation");
        let thread_generation: i64 = activation_route.get("thread_generation");
        let parent_thread_id: Option<String> = activation_route.get("parent_thread_id");
        let thread_group_id: Option<String> = activation_route.get("thread_group_id");
        let supervisor_kind =
            parse_thread_supervisor_kind(&activation_route.get::<String, _>("supervisor_kind"))?;
        let supervisor_id: Option<String> = activation_route.get("supervisor_id");
        let thread_kind: String = activation_route.get("thread_kind");
        let origin_evaluation_id: Option<String> = activation_route.get("origin_evaluation_id");
        if activation_generation != thread_generation {
            tx.commit().await?;
            return Ok(ActivationOutcomeCommit::StaleGeneration);
        }
        if let Some(event_id) = sqlx::query_scalar::<_, String>(
            "SELECT event_id FROM evaluation_outcomes WHERE activation_id = ?",
        )
        .bind(activation_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            tx.commit().await?;
            return Ok(ActivationOutcomeCommit::Existing { event_id });
        }
        if let Some(event_id) = sqlx::query_scalar::<_, String>(
            "SELECT event_id FROM thread_outcomes WHERE root_turn_id = ?",
        )
        .bind(root_turn_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            tx.commit().await?;
            return Ok(ActivationOutcomeCommit::Existing { event_id });
        }
        let activation_status: String = activation_route.get("activation_status");
        let claimant: Option<String> = activation_route.get("activation_claimant");
        if expected_claimant.is_some() && claimant.as_deref() != expected_claimant {
            tx.commit().await?;
            return Ok(ActivationOutcomeCommit::StaleActivation);
        }
        if activation_status != ThreadActivationStatus::Running.as_str() {
            let existing = sqlx::query_scalar::<_, String>(
                "SELECT event_id FROM thread_outcomes WHERE root_turn_id = ?",
            )
            .bind(root_turn_id)
            .fetch_optional(&mut *tx)
            .await?;
            tx.commit().await?;
            return Ok(match existing {
                Some(event_id) => ActivationOutcomeCommit::Existing { event_id },
                None => ActivationOutcomeCommit::StaleActivation,
            });
        }
        if disposition == "provider_wait" {
            let resource = event
                .payload
                .get("provider_resource")
                .and_then(JsonValue::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or("Provider wait outcome 缺少 provider_resource")?;
            let dependency_generation = event
                .payload
                .get("provider_wait_generation")
                .and_then(JsonValue::as_u64)
                .filter(|value| *value > 0)
                .ok_or("Provider wait outcome 缺少有效的 provider_wait_generation")?;
            let thread_generation_u64 = u64::try_from(thread_generation)?;
            let dependency_id = stable_scheduler_dependency_id(
                SchedulerDependencyOwnerKind::Thread,
                thread_id,
                thread_generation_u64,
                SchedulerDependencyKind::Resource,
                resource,
                dependency_generation,
            );
            append_event_in_transaction(&mut tx, event).await?;
            let activation_terminal = sqlx::query(
                r#"UPDATE thread_activations
                   SET revision = revision + 1, status = 'completed', claimed_by = NULL,
                       lease_expires_at = NULL, updated_at = ?
                   WHERE id = ? AND generation = ? AND status = 'running'"#,
            )
            .bind(&now)
            .bind(activation_id)
            .bind(activation_generation)
            .execute(&mut *tx)
            .await?;
            if activation_terminal.rows_affected() != 1 {
                return Err(format!(
                    "Provider wait outcome 无法原子结束 Activation '{}'",
                    activation_id
                )
                .into());
            }
            sqlx::query(
                r#"UPDATE thread_signals
                   SET status = 'acknowledged', acknowledged_at = ?
                   WHERE id IN (
                     SELECT signal_id FROM activation_signals WHERE activation_id = ?
                   ) AND status = 'claimed'"#,
            )
            .bind(&now)
            .bind(activation_id)
            .execute(&mut *tx)
            .await?;
            // A newer wait supersedes an older still-pending wait for the same
            // Thread generation and resource. Satisfied history remains an
            // immutable audit trail.
            sqlx::query(
                r#"UPDATE scheduler_dependencies
                   SET status = 'cancelled', updated_at = ?
                   WHERE owner_kind = 'thread' AND owner_id = ?
                     AND owner_generation = ? AND dependency_kind = 'resource'
                     AND dependency_id = ? AND status = 'pending' AND id <> ?"#,
            )
            .bind(&now)
            .bind(thread_id)
            .bind(thread_generation)
            .bind(resource)
            .bind(&dependency_id)
            .execute(&mut *tx)
            .await?;
            let metadata = serde_json::json!({
                "source": "provider_wait",
                "context_id": event.payload.get("context_id").cloned().unwrap_or(JsonValue::Null),
                "session_id": session_id,
                "activation_id": activation_id,
                "wait_event_id": event.id,
                "runtime_failure_kind": event.payload.get("runtime_failure_kind").cloned().unwrap_or(JsonValue::Null),
                "runtime_failure_stage": event.payload.get("runtime_failure_stage").cloned().unwrap_or(JsonValue::Null),
                "runtime_failure_incident_id": event.payload.get("runtime_failure_incident_id").cloned().unwrap_or(JsonValue::Null),
            });
            let inserted = sqlx::query(
                r#"INSERT OR IGNORE INTO scheduler_dependencies
                   (id, owner_kind, owner_id, owner_generation,
                    dependency_kind, dependency_id, dependency_generation,
                    required, status, metadata_json, created_at, updated_at)
                   VALUES (?, 'thread', ?, ?, 'resource', ?, ?,
                           1, 'pending', ?, ?, ?)"#,
            )
            .bind(&dependency_id)
            .bind(thread_id)
            .bind(thread_generation)
            .bind(resource)
            .bind(i64::try_from(dependency_generation)?)
            .bind(serde_json::to_string(&metadata)?)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            if inserted.rows_affected() != 1 {
                let row = sqlx::query("SELECT * FROM scheduler_dependencies WHERE id = ?")
                    .bind(&dependency_id)
                    .fetch_one(&mut *tx)
                    .await?;
                let current = scheduler_dependency_from_row(&row)?;
                if current.owner_id != thread_id
                    || current.owner_generation != thread_generation_u64
                    || current.dependency_kind != SchedulerDependencyKind::Resource
                    || current.dependency_id != resource
                    || current.dependency_generation != dependency_generation
                    || current.status != SchedulerDependencyStatus::Pending
                {
                    return Err(format!(
                        "Provider wait dependency ID '{}' 已被不同内容占用",
                        dependency_id
                    )
                    .into());
                }
            }
            let thread_update = sqlx::query(
                r#"UPDATE threads SET revision = revision + 1, updated_at = ?
                   WHERE id = ? AND generation = ? AND status = 'open'"#,
            )
            .bind(&now)
            .bind(thread_id)
            .bind(thread_generation)
            .execute(&mut *tx)
            .await?;
            if thread_update.rows_affected() != 1 {
                return Err(
                    format!("Provider wait outcome 的 Thread '{}' 已终结", thread_id).into(),
                );
            }
            sqlx::query(
                "INSERT OR IGNORE INTO evaluation_outcomes (activation_id, session_id, disposition, event_id, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(activation_id)
            .bind(session_id)
            .bind(disposition)
            .bind(&event.id)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            let activity_at = event
                .timestamp
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
                .bind(&activity_at)
                .bind(&activity_at)
                .bind(session_id)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            return Ok(ActivationOutcomeCommit::Suspended { dependency_id });
        }
        let result_text = event.payload.get("text").and_then(JsonValue::as_str);
        let terminal_kind = event
            .payload
            .get("terminal_kind")
            .and_then(JsonValue::as_str)
            .filter(|value| matches!(*value, "completed" | "failed" | "cancelled"))
            .unwrap_or_else(|| {
                if event.topic == "chat/reply"
                    && event.payload.get("runtime_failure_kind").is_some()
                {
                    ThreadLifecycle::Failed.as_str()
                } else {
                    ThreadLifecycle::Completed.as_str()
                }
            });
        if terminal_kind == ThreadLifecycle::Completed.as_str() {
            let pending_input = sqlx::query_scalar::<_, Option<String>>(
                crate::memory::delegation_return::PENDING_INPUT,
            )
            .bind(thread_id)
            .bind(thread_generation)
            .fetch_one(&mut *tx)
            .await?;
            if let Some(kind) = pending_input {
                tx.commit().await?;
                return Ok(if kind == "steering" {
                    ActivationOutcomeCommit::DeferredByDirectedInput
                } else {
                    ActivationOutcomeCommit::DeferredByDelegationReturn
                });
            }
            let open_group_ids = sqlx::query_scalar::<_, String>(
                r#"SELECT id FROM thread_groups
                   WHERE ((supervisor_kind = 'thread'
                           AND supervisor_id = ?
                           AND generation = ?)
                          OR (supervisor_kind = 'evaluation'
                              AND supervisor_id = ?))
                     AND status = 'open'
                     AND terminal_count < required_count
                   ORDER BY created_at, id"#,
            )
            .bind(thread_id)
            .bind(thread_generation)
            .bind(activation_id)
            .fetch_all(&mut *tx)
            .await?;
            if !open_group_ids.is_empty() {
                tx.commit().await?;
                return Ok(ActivationOutcomeCommit::DeferredByOpenThreadGroups {
                    group_ids: open_group_ids,
                });
            }
        }
        let outcome_id = format!("outcome_{thread_id}_g{thread_generation}");
        let artifact_refs = event
            .payload
            .get("artifact_refs")
            .and_then(JsonValue::as_array)
            .cloned()
            .unwrap_or_default();
        let mut evidence_refs = event
            .payload
            .get("evidence_refs")
            .and_then(JsonValue::as_array)
            .cloned()
            .unwrap_or_default();
        if evidence_refs.is_empty() {
            evidence_refs.push(JsonValue::String(event.id.clone()));
        }
        let reported_check_results = event
            .payload
            .get("check_results")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        let reported_failures = event
            .payload
            .get("unresolved_failures")
            .and_then(JsonValue::as_array)
            .cloned()
            .unwrap_or_default();
        let completion_contract: JsonValue =
            serde_json::from_str(&activation_route.get::<String, _>("completion_contract_json"))?;
        let terminal_lifecycle = parse_thread_lifecycle(terminal_kind)?;
        let mut completion = evaluate_thread_completion_contract(
            &completion_contract,
            terminal_lifecycle,
            result_text,
            &artifact_refs,
            &evidence_refs,
            &reported_check_results,
            &reported_failures,
        );
        if terminal_lifecycle == ThreadLifecycle::Failed
            && completion.unresolved_failures.is_empty()
        {
            completion.unresolved_failures.push(
                event
                    .payload
                    .get("runtime_failure_kind")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("thread_failed")
                    .to_string(),
            );
        }
        let is_objective_primary_execution = thread_kind == ThreadKind::Execution.as_str()
            && supervisor_kind == ThreadSupervisorKind::Objective
            && supervisor_id.is_some()
            && origin_evaluation_id.is_none();
        let routed_objective_id = event
            .payload
            .get("objective_id")
            .and_then(JsonValue::as_str);
        let routed_evaluation_id = event
            .payload
            .get("objective_evaluation_id")
            .and_then(JsonValue::as_str);
        let objective_evaluation_elapsed_seconds = i64::try_from(
            event
                .payload
                .get("objective_evaluation_elapsed_seconds")
                .and_then(JsonValue::as_u64)
                .unwrap_or_default(),
        )?;
        let completion_objective_id = routed_objective_id.or_else(|| {
            is_objective_primary_execution
                .then_some(supervisor_id.as_deref())
                .flatten()
        });
        let mut objective_is_terminal = false;
        if let Some(objective_id) = completion_objective_id {
            let row = sqlx::query(
                r#"SELECT status, active_evaluation_id, completion_intent_json,
                   EXISTS (
                     SELECT 1 FROM threads target JOIN thread_signals input ON input.thread_id = target.id
                     WHERE target.supervisor_id = objectives.id
                       AND target.supervisor_kind = 'objective' AND target.kind = 'execution'
                       AND target.origin_evaluation_id IS NULL
                       AND target.supervision_generation = objectives.generation
                       AND target.agent_id = objectives.agent_id AND target.context_id = objectives.context_id
                       AND target.session_id = objectives.coordinator_session_id
                       AND target.status = 'open' AND target.control_state = 'active'
                       AND input.thread_generation = target.generation
                       AND input.kind = 'chat/steering' AND input.status = 'pending'
                   ) AS pending_directed_input
                   FROM objectives WHERE id = ?"#,
            )
            .bind(objective_id)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(row) = row {
                let status: String = row.get("status");
                objective_is_terminal =
                    matches!(status.as_str(), "completed" | "cancelled" | "failed");
                let active_evaluation_id: Option<String> = row.get("active_evaluation_id");
                let completion_intent_json: Option<String> = row.get("completion_intent_json");
                if !objective_is_terminal
                    && terminal_lifecycle == ThreadLifecycle::Completed
                    && status == ObjectiveStatus::Active.as_str()
                    && !row.get::<bool, _>("pending_directed_input")
                {
                    if let Some(intent_json) = completion_intent_json {
                        let intent: ObjectiveCompletionIntent = serde_json::from_str(&intent_json)?;
                        let routed_completion_matches = routed_objective_id == Some(objective_id)
                            && routed_evaluation_id == Some(intent.evaluation_id.as_str());
                        let primary_completion_matches = is_objective_primary_execution
                            && supervisor_id.as_deref() == Some(objective_id);
                        if (routed_completion_matches || primary_completion_matches)
                            && intent.activation_id == activation_id
                            && active_evaluation_id.as_deref()
                                == Some(intent.evaluation_id.as_str())
                        {
                            let completed = sqlx::query(
                                r#"UPDATE objectives
                                   SET status = 'completed', status_reason = ?,
                                       wait_condition_json = NULL,
                                       completion_intent_json = NULL,
                                       active_evaluation_id = NULL,
                                       evaluation_lease_expires_at = NULL,
                                       time_used_seconds = time_used_seconds + ?,
                                       revision = revision + 1, updated_at = ?
                                   WHERE id = ? AND status = 'active'
                                     AND active_evaluation_id = ?
                                     AND completion_intent_json = ?"#,
                            )
                            .bind(&intent.reason)
                            .bind(objective_evaluation_elapsed_seconds)
                            .bind(&now)
                            .bind(objective_id)
                            .bind(&intent.evaluation_id)
                            .bind(&intent_json)
                            .execute(&mut *tx)
                            .await?;
                            if completed.rows_affected() != 1 {
                                return Err(format!(
                                    "Objective '{}' completion intent 无法原子提交",
                                    objective_id
                                )
                                .into());
                            }
                            objective_is_terminal = true;
                        }
                    }
                }
            }
        }
        if is_objective_primary_execution && !objective_is_terminal {
            append_event_in_transaction(&mut tx, event).await?;
            let activation_terminal_status = match terminal_lifecycle {
                ThreadLifecycle::Completed => ThreadActivationStatus::Succeeded,
                ThreadLifecycle::Failed => ThreadActivationStatus::Failed,
                ThreadLifecycle::Cancelled => ThreadActivationStatus::Cancelled,
                ThreadLifecycle::Open => {
                    return Err("Objective Activation outcome 不能以 open lifecycle 收口".into());
                }
            };
            let activation_terminal = sqlx::query(
                r#"UPDATE thread_activations
                   SET revision = revision + 1, status = ?, claimed_by = NULL,
                       lease_expires_at = NULL, updated_at = ?
                   WHERE id = ? AND generation = ? AND status = 'running'"#,
            )
            .bind(thread_activation_status_storage(activation_terminal_status))
            .bind(&now)
            .bind(activation_id)
            .bind(activation_generation)
            .execute(&mut *tx)
            .await?;
            if activation_terminal.rows_affected() != 1 {
                return Err(format!(
                    "Objective Activation outcome 无法原子提交 Activation '{}' 终态",
                    activation_id
                )
                .into());
            }
            sqlx::query(
                r#"UPDATE thread_signals
                   SET status = 'acknowledged', acknowledged_at = ?
                   WHERE id IN (
                     SELECT signal_id FROM activation_signals WHERE activation_id = ?
                   ) AND status = 'claimed'"#,
            )
            .bind(&now)
            .bind(activation_id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO evaluation_outcomes (activation_id, session_id, disposition, event_id, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(activation_id)
            .bind(session_id)
            .bind(disposition)
            .bind(&event.id)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            let activity_at = event
                .timestamp
                .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
            sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
                .bind(&activity_at)
                .bind(&activity_at)
                .bind(session_id)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            return Ok(ActivationOutcomeCommit::Committed {
                ready_signal_event_ids: Vec::new(),
                ready_supervisor_event_ids: Vec::new(),
            });
        }
        let check_results = completion.check_results;
        let unresolved_failures = completion
            .unresolved_failures
            .iter()
            .cloned()
            .map(JsonValue::String)
            .collect::<Vec<_>>();
        append_event_in_transaction(&mut tx, event).await?;
        let terminal_event_sequence =
            sqlx::query_scalar::<_, i64>("SELECT rowid FROM events WHERE id = ?")
                .bind(&event.id)
                .fetch_one(&mut *tx)
                .await?;
        let result = sqlx::query(
            r#"INSERT INTO thread_outcomes
               (thread_id, outcome_id, thread_generation, root_turn_id, activation_id,
                session_id, terminal_kind, disposition, event_id, summary,
                artifact_refs_json, evidence_refs_json, check_results_json,
                unresolved_failures_json, terminal_event_sequence, created_at, delivered_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(root_turn_id) DO NOTHING"#,
        )
        .bind(thread_id)
        .bind(&outcome_id)
        .bind(thread_generation)
        .bind(root_turn_id)
        .bind(activation_id)
        .bind(session_id)
        .bind(terminal_kind)
        .bind(disposition)
        .bind(&event.id)
        .bind(result_text)
        .bind(serde_json::to_string(&artifact_refs)?)
        .bind(serde_json::to_string(&evidence_refs)?)
        .bind(serde_json::to_string(&check_results)?)
        .bind(serde_json::to_string(&unresolved_failures)?)
        .bind(terminal_event_sequence)
        .bind(&now)
        .bind(if event.topic == "chat/reply" {
            Some(now.as_str())
        } else {
            None
        })
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 0 {
            let existing =
                sqlx::query("SELECT event_id FROM thread_outcomes WHERE root_turn_id = ?")
                    .bind(root_turn_id)
                    .fetch_one(&mut *tx)
                    .await?;
            tx.rollback().await?;
            return Ok(ActivationOutcomeCommit::Existing {
                event_id: existing.get("event_id"),
            });
        }
        let thread_status = terminal_kind;
        let (delivery_status, delivery_event_id) = match event.topic.as_str() {
            "chat/reply" => ("delivered", Some(event.id.as_str())),
            "runtime/thread_result" if !supervisor_kind.returns_to_parent() => ("pending", None),
            _ => ("none", None),
        };
        let terminal = sqlx::query(
            r#"UPDATE threads
               SET revision = revision + 1,
                   status = ?,
                   result_text = COALESCE(?, result_text),
                   result_event_id = ?,
                   delivery_status = ?,
                   delivery_event_id = ?,
                   updated_at = ?
               WHERE id = ? AND root_turn_id = ? AND session_id = ?
                 AND status NOT IN ('completed', 'failed', 'cancelled')"#,
        )
        .bind(thread_status)
        .bind(result_text)
        .bind(&event.id)
        .bind(delivery_status)
        .bind(delivery_event_id)
        .bind(&now)
        .bind(thread_id)
        .bind(root_turn_id)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
        if terminal.rows_affected() != 1 {
            return Err(format!(
                "Evaluation outcome 无法原子提交 Thread '{}' 终态",
                thread_id
            )
            .into());
        }
        sqlx::query(
            r#"UPDATE scheduler_dependencies
               SET status = 'cancelled', updated_at = ?
               WHERE owner_kind = 'thread' AND owner_id = ?
                 AND owner_generation = ? AND status = 'pending'"#,
        )
        .bind(&now)
        .bind(thread_id)
        .bind(thread_generation)
        .execute(&mut *tx)
        .await?;
        let mut ready_signal_event_ids = Vec::new();
        let mut ready_supervisor_event_ids = Vec::new();
        if let Some(group_id) = thread_group_id.as_deref() {
            let member_status = match terminal_kind {
                "completed" if completion.passed => ThreadGroupMemberStatus::Completed,
                "completed" => ThreadGroupMemberStatus::Failed,
                "cancelled" => ThreadGroupMemberStatus::Cancelled,
                _ => ThreadGroupMemberStatus::Failed,
            };
            let member = sqlx::query(
                r#"UPDATE thread_group_members
                   SET status = ?, outcome_id = ?, updated_at = ?
                   WHERE group_id = ? AND thread_id = ? AND status = 'pending'"#,
            )
            .bind(member_status.as_str())
            .bind(&outcome_id)
            .bind(&now)
            .bind(group_id)
            .bind(thread_id)
            .execute(&mut *tx)
            .await?;
            if member.rows_affected() == 1 {
                let group = sqlx::query(
                    r#"SELECT policy, required_count, status, supervisor_kind,
                              supervisor_id, generation, context_id, session_id,
                              completion_contract_json
                       FROM thread_groups WHERE id = ?"#,
                )
                .bind(group_id)
                .fetch_one(&mut *tx)
                .await?;
                let required_count = u64::try_from(group.get::<i64, _>("required_count"))?;
                let counts = sqlx::query(
                    r#"SELECT
                         SUM(CASE WHEN required = 1 AND status <> 'pending' THEN 1 ELSE 0 END)
                           AS terminal_count,
                         SUM(CASE WHEN required = 1 AND status = 'completed' THEN 1 ELSE 0 END)
                           AS successful_count
                       FROM thread_group_members WHERE group_id = ?"#,
                )
                .bind(group_id)
                .fetch_one(&mut *tx)
                .await?;
                let terminal_count = u64::try_from(counts.get::<i64, _>("terminal_count"))?;
                let successful_count = u64::try_from(counts.get::<i64, _>("successful_count"))?;
                let policy = parse_thread_group_policy(&group.get::<String, _>("policy"))?;
                let current_status = parse_thread_group_status(&group.get::<String, _>("status"))?;
                let group_contract: JsonValue =
                    serde_json::from_str(&group.get::<String, _>("completion_contract_json"))?;
                let group_evaluation = evaluate_thread_group_contract(
                    policy,
                    required_count,
                    terminal_count,
                    successful_count,
                    &group_contract,
                );
                let next_status = group_evaluation.status;
                let terminal_summary = serde_json::json!({
                    "group_id": group_id,
                    "status": next_status.as_str(),
                    "policy": policy.as_str(),
                    "required_count": required_count,
                    "terminal_count": terminal_count,
                    "successful_count": successful_count,
                    "completion_contract": group_contract,
                    "contract_results": group_evaluation.contract_results,
                    "last_outcome_id": outcome_id,
                    "last_thread_id": thread_id,
                });
                let barrier_event_id = format!(
                    "thread_group_barrier_{}_g{}",
                    group_id,
                    group.get::<i64, _>("generation")
                );
                let group_update = sqlx::query(
                    r#"UPDATE thread_groups
                       SET revision = revision + 1, terminal_count = ?,
                           successful_count = ?, status = ?,
                           terminal_summary_json = ?, barrier_event_id = ?,
                           updated_at = ?, satisfied_at = ?
                       WHERE id = ? AND status = 'open'"#,
                )
                .bind(i64::try_from(terminal_count)?)
                .bind(i64::try_from(successful_count)?)
                .bind(next_status.as_str())
                .bind(serde_json::to_string(&terminal_summary)?)
                .bind(if next_status.is_terminal() {
                    Some(barrier_event_id.as_str())
                } else {
                    None
                })
                .bind(&now)
                .bind(if next_status.is_terminal() {
                    Some(now.as_str())
                } else {
                    None
                })
                .bind(group_id)
                .execute(&mut *tx)
                .await?;
                if current_status == ThreadGroupStatus::Open
                    && next_status.is_terminal()
                    && group_update.rows_affected() == 1
                {
                    let supervisor_kind =
                        parse_thread_supervisor_kind(&group.get::<String, _>("supervisor_kind"))?;
                    let supervisor_id: String = group.get("supervisor_id");
                    let group_context_id: String = group.get("context_id");
                    let group_session_id: String = group.get("session_id");
                    let mut payload = serde_json::Map::new();
                    payload.insert(
                        "context_id".to_string(),
                        JsonValue::String(group_context_id.clone()),
                    );
                    payload.insert(
                        "thread_group_id".to_string(),
                        JsonValue::String(group_id.to_string()),
                    );
                    payload.insert(
                        "thread_group_status".to_string(),
                        JsonValue::String(next_status.as_str().to_string()),
                    );
                    payload.insert(
                        "wake_policy".to_string(),
                        JsonValue::String("direct_signal".into()),
                    );
                    payload.insert("terminal_summary".to_string(), terminal_summary);
                    let (topic, event_type, signal_target_thread_id) = match supervisor_kind {
                        ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation => {
                            let parent_id = parent_thread_id.as_deref().ok_or_else(|| {
                                format!(
                                    "attached Thread Group '{}' 的成员 '{}' 缺少 parent_thread_id",
                                    group_id, thread_id
                                )
                            })?;
                            let parent = sqlx::query(
                                "SELECT session_id, root_turn_id, status FROM threads WHERE id = ?",
                            )
                            .bind(parent_id)
                            .fetch_one(&mut *tx)
                            .await?;
                            payload.insert(
                                "session_id".to_string(),
                                JsonValue::String(parent.get("session_id")),
                            );
                            payload.insert(
                                "thread_id".to_string(),
                                JsonValue::String(parent_id.to_string()),
                            );
                            payload.insert(
                                "root_turn_id".to_string(),
                                JsonValue::String(parent.get("root_turn_id")),
                            );
                            payload.insert(
                                "tool_name".to_string(),
                                JsonValue::String("thread_group".into()),
                            );
                            payload.insert(
                                "tool_status".to_string(),
                                JsonValue::String(
                                    if next_status == ThreadGroupStatus::Satisfied {
                                        "success"
                                    } else {
                                        "error"
                                    }
                                    .into(),
                                ),
                            );
                            payload.insert(
                                "text".to_string(),
                                JsonValue::String(format!(
                                    "Thread Group '{}' 已终止：{}（{}/{} 成功）",
                                    group_id,
                                    next_status.as_str(),
                                    successful_count,
                                    required_count
                                )),
                            );
                            (
                                "chat/thread_group_terminal",
                                TYPE_TOOL_OUTPUT.to_string(),
                                (parent.get::<String, _>("status") == "open")
                                    .then(|| parent_id.to_string()),
                            )
                        }
                        ThreadSupervisorKind::Objective => {
                            payload.insert(
                                "session_id".to_string(),
                                JsonValue::String(group_session_id),
                            );
                            payload.insert(
                                "objective_id".to_string(),
                                JsonValue::String(supervisor_id.clone()),
                            );
                            payload.insert(
                                "correlation_id".to_string(),
                                JsonValue::String(group_id.to_string()),
                            );
                            (
                                "runtime/thread_group_terminal",
                                "runtime_control".to_string(),
                                None,
                            )
                        }
                        ThreadSupervisorKind::Runtime => {
                            payload.insert(
                                "session_id".to_string(),
                                JsonValue::String(group_session_id),
                            );
                            payload.insert(
                                "runtime_supervisor_id".to_string(),
                                JsonValue::String(supervisor_id.clone()),
                            );
                            (
                                "runtime/thread_group_terminal",
                                "runtime_control".to_string(),
                                None,
                            )
                        }
                        ThreadSupervisorKind::None | ThreadSupervisorKind::Legacy => {
                            return Err(format!(
                                "Thread Group '{}' 不能由 {:?} supervisor 收口",
                                group_id, supervisor_kind
                            )
                            .into());
                        }
                    };
                    let barrier = Event::new(
                        barrier_event_id,
                        "Runtime".to_string(),
                        event_type,
                        topic.to_string(),
                        payload,
                    );
                    append_event_in_transaction(&mut tx, &barrier).await?;
                    if matches!(
                        supervisor_kind,
                        ThreadSupervisorKind::Objective | ThreadSupervisorKind::Runtime
                    ) {
                        ready_supervisor_event_ids.push(barrier.id.clone());
                    }
                    let group_generation = group.get::<i64, _>("generation");
                    sqlx::query(
                        r#"UPDATE scheduler_dependencies
                           SET status = 'satisfied', satisfied_by_event_id = ?,
                               satisfied_at = ?, updated_at = ?
                           WHERE dependency_kind = 'thread_group'
                             AND dependency_id = ?
                             AND dependency_generation = ?
                             AND status = 'pending'"#,
                    )
                    .bind(&barrier.id)
                    .bind(&now)
                    .bind(&now)
                    .bind(group_id)
                    .bind(group_generation)
                    .execute(&mut *tx)
                    .await?;
                    if supervisor_kind == ThreadSupervisorKind::Objective {
                        let legacy_wait =
                            serde_json::to_string(&ObjectiveWaitCondition::ThreadGroup {
                                group_id: group_id.to_string(),
                            })?;
                        sqlx::query(
                            r#"UPDATE objectives
                               SET wait_condition_json = NULL, status_reason = NULL,
                                   revision = revision + 1, updated_at = ?
                               WHERE id = ? AND wait_condition_json = ?"#,
                        )
                        .bind(&now)
                        .bind(&supervisor_id)
                        .bind(legacy_wait)
                        .execute(&mut *tx)
                        .await?;
                    }
                    if let Some(target_thread_id) = signal_target_thread_id.as_deref() {
                        append_direct_thread_signal_in_transaction(
                            &mut tx,
                            &barrier,
                            target_thread_id,
                        )
                        .await?;
                        ready_signal_event_ids.push(barrier.id.clone());
                    }
                }
            }
        } else {
            let terminal_event_id = format!("thread_terminal_{thread_id}_g{thread_generation}");
            let mut payload = serde_json::Map::new();
            payload.insert(
                "context_id".to_string(),
                event
                    .payload
                    .get("context_id")
                    .cloned()
                    .ok_or("Evaluation outcome Event 缺少 context_id")?,
            );
            payload.insert(
                "thread_id".to_string(),
                JsonValue::String(thread_id.to_string()),
            );
            payload.insert(
                "thread_generation".to_string(),
                JsonValue::from(thread_generation),
            );
            payload.insert(
                "outcome_id".to_string(),
                JsonValue::String(outcome_id.clone()),
            );
            payload.insert(
                "terminal_kind".to_string(),
                JsonValue::String(terminal_kind.to_string()),
            );
            payload.insert(
                "wake_policy".to_string(),
                JsonValue::String("direct_signal".into()),
            );
            payload.insert(
                "terminal_summary".to_string(),
                serde_json::json!({
                    "thread_id": thread_id,
                    "outcome_id": outcome_id,
                    "terminal_kind": terminal_kind,
                    "summary": result_text,
                    "artifact_refs": artifact_refs,
                    "evidence_refs": evidence_refs,
                    "check_results": check_results,
                    "unresolved_failures": unresolved_failures,
                }),
            );
            let (topic, event_type, signal_target_thread_id) = match supervisor_kind {
                ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation => {
                    let parent_id = parent_thread_id.as_deref().ok_or_else(|| {
                        format!(
                            "attached Thread '{}' 缺少 parent_thread_id，无法向父 Thread 交付",
                            thread_id
                        )
                    })?;
                    let parent = sqlx::query(
                        "SELECT session_id, root_turn_id, status FROM threads WHERE id = ?",
                    )
                    .bind(parent_id)
                    .fetch_one(&mut *tx)
                    .await?;
                    payload.insert(
                        "session_id".to_string(),
                        JsonValue::String(parent.get("session_id")),
                    );
                    payload.insert(
                        "thread_id".to_string(),
                        JsonValue::String(parent_id.to_string()),
                    );
                    payload.insert(
                        "completed_thread_id".to_string(),
                        JsonValue::String(thread_id.to_string()),
                    );
                    payload.insert(
                        "root_turn_id".to_string(),
                        JsonValue::String(parent.get("root_turn_id")),
                    );
                    payload.insert("tool_name".to_string(), JsonValue::String("thread".into()));
                    payload.insert(
                        "tool_status".to_string(),
                        JsonValue::String(
                            if terminal_kind == ThreadLifecycle::Completed.as_str() {
                                "success"
                            } else {
                                "error"
                            }
                            .into(),
                        ),
                    );
                    payload.insert(
                        "text".to_string(),
                        JsonValue::String(format!(
                            "Thread '{}' 已终止：{}",
                            thread_id, terminal_kind
                        )),
                    );
                    (
                        "chat/thread_terminal",
                        TYPE_TOOL_OUTPUT.to_string(),
                        (parent.get::<String, _>("status") == "open")
                            .then(|| parent_id.to_string()),
                    )
                }
                ThreadSupervisorKind::Objective => {
                    payload.insert(
                        "session_id".to_string(),
                        JsonValue::String(session_id.to_string()),
                    );
                    payload.insert(
                        "objective_id".to_string(),
                        JsonValue::String(
                            supervisor_id
                                .clone()
                                .ok_or("durable Thread 缺少 Objective supervisor_id")?,
                        ),
                    );
                    payload.insert(
                        "correlation_id".to_string(),
                        JsonValue::String(thread_id.to_string()),
                    );
                    (
                        "runtime/thread_terminal",
                        "runtime_control".to_string(),
                        None,
                    )
                }
                ThreadSupervisorKind::Runtime => {
                    payload.insert(
                        "session_id".to_string(),
                        JsonValue::String(session_id.to_string()),
                    );
                    payload.insert(
                        "runtime_supervisor_id".to_string(),
                        JsonValue::String(
                            supervisor_id
                                .clone()
                                .ok_or("Runtime Thread 缺少 supervisor_id")?,
                        ),
                    );
                    (
                        "runtime/thread_terminal",
                        "runtime_control".to_string(),
                        None,
                    )
                }
                ThreadSupervisorKind::None | ThreadSupervisorKind::Legacy => {
                    ("", String::new(), None)
                }
            };
            if !topic.is_empty() {
                let terminal_event = Event::new(
                    terminal_event_id,
                    "Runtime".to_string(),
                    event_type,
                    topic.to_string(),
                    payload,
                );
                append_event_in_transaction(&mut tx, &terminal_event).await?;
                if let Some(target_thread_id) = signal_target_thread_id.as_deref() {
                    append_direct_thread_signal_in_transaction(
                        &mut tx,
                        &terminal_event,
                        target_thread_id,
                    )
                    .await?;
                    ready_signal_event_ids.push(terminal_event.id.clone());
                } else if matches!(
                    supervisor_kind,
                    ThreadSupervisorKind::Objective | ThreadSupervisorKind::Runtime
                ) {
                    ready_supervisor_event_ids.push(terminal_event.id.clone());
                }
            }
        }
        if let Some(covers) = event.payload.get("covers").and_then(JsonValue::as_array) {
            for thread_id in covers.iter().filter_map(JsonValue::as_str) {
                let updated = sqlx::query(
                    "UPDATE threads SET revision = revision + 1, delivery_status = 'delivered', delivery_event_id = ?, updated_at = ? WHERE id = ? AND session_id = ? AND delivery_status IN ('pending', 'deferred')",
                )
                .bind(&event.id)
                .bind(&now)
                .bind(thread_id)
                .bind(session_id)
                .execute(&mut *tx)
                .await?;
                if updated.rows_affected() != 1 {
                    return Err(format!(
                        "Delivery outcome 无法覆盖 Thread '{}'：它不属于当前 Session、已被交付或不是 pending/deferred",
                        thread_id
                    )
                    .into());
                }
            }
        }
        if let Some(covers) = event
            .payload
            .get("defer_covers")
            .and_then(JsonValue::as_array)
        {
            for thread_id in covers.iter().filter_map(JsonValue::as_str) {
                sqlx::query(
                    "UPDATE threads SET revision = revision + 1, delivery_status = 'deferred', updated_at = ? WHERE id = ? AND session_id = ? AND delivery_status = 'pending'",
                )
                .bind(&now)
                .bind(thread_id)
                .bind(session_id)
                .execute(&mut *tx)
                .await?;
            }
        }
        let activation_terminal_status = match terminal_lifecycle {
            ThreadLifecycle::Completed => ThreadActivationStatus::Succeeded,
            ThreadLifecycle::Failed => ThreadActivationStatus::Failed,
            ThreadLifecycle::Cancelled => ThreadActivationStatus::Cancelled,
            ThreadLifecycle::Open => {
                return Err("Thread outcome 不能以 open lifecycle 收口 Activation".into());
            }
        };
        let activation_terminal = sqlx::query(
            r#"UPDATE thread_activations
               SET revision = revision + 1, status = ?, claimed_by = NULL,
                   lease_expires_at = NULL, updated_at = ?
               WHERE id = ? AND generation = ? AND status = 'running'"#,
        )
        .bind(thread_activation_status_storage(activation_terminal_status))
        .bind(&now)
        .bind(activation_id)
        .bind(activation_generation)
        .execute(&mut *tx)
        .await?;
        if activation_terminal.rows_affected() != 1 {
            return Err(format!(
                "Evaluation outcome 无法原子提交 Activation '{}' 终态",
                activation_id
            )
            .into());
        }
        sqlx::query(
            r#"UPDATE thread_signals
               SET status = 'acknowledged', acknowledged_at = ?
               WHERE id IN (
                 SELECT signal_id FROM activation_signals WHERE activation_id = ?
               ) AND status = 'claimed'"#,
        )
        .bind(&now)
        .bind(activation_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT OR IGNORE INTO evaluation_outcomes (activation_id, session_id, disposition, event_id, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(activation_id)
        .bind(session_id)
        .bind(disposition)
        .bind(&event.id)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        let activity_at = event
            .timestamp
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
            .bind(&activity_at)
            .bind(&activity_at)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(ActivationOutcomeCommit::Committed {
            ready_signal_event_ids,
            ready_supervisor_event_ids,
        })
    }

    async fn restart_dialogue_turn(
        &self,
        request: DialogueTurnRetryRequest,
    ) -> Result<DialogueTurnRetryMutation, Box<dyn std::error::Error + Send + Sync>> {
        let root_turn_id = request
            .event
            .payload
            .get("root_turn_id")
            .and_then(JsonValue::as_str)
            .ok_or("DialogueTurn retry Event 缺少 root_turn_id")?;
        let context_id = request
            .event
            .payload
            .get("context_id")
            .and_then(JsonValue::as_str)
            .ok_or("DialogueTurn retry Event 缺少 context_id")?;
        let session_id = request
            .event
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            .ok_or("DialogueTurn retry Event 缺少 session_id")?;
        let principal_id = request
            .event
            .payload
            .get("principal_id")
            .and_then(JsonValue::as_str)
            .ok_or("DialogueTurn retry Event 缺少 principal_id")?;
        let expected_revision = i64::try_from(request.expected_thread_revision)
            .map_err(|_| "DialogueTurn Thread revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;

        // Take SQLite's single Writer before the idempotency read.  Without
        // this first no-op write, two concurrent requests can both observe a
        // missing retry Event in deferred read transactions; the loser then
        // fails with SQLITE_BUSY_SNAPSHOT instead of observing the winner's
        // durable Event as an idempotent retry.
        sqlx::query("UPDATE threads SET revision = revision WHERE root_turn_id = ?")
            .bind(root_turn_id)
            .execute(&mut *tx)
            .await?;
        if stored_event_in_transaction(&mut tx, &request.event.id, context_id)
            .await?
            .is_some()
        {
            let row = sqlx::query("SELECT * FROM threads WHERE root_turn_id = ?")
                .bind(root_turn_id)
                .fetch_optional(&mut *tx)
                .await?;
            let Some(row) = row else {
                tx.commit().await?;
                return Ok(DialogueTurnRetryMutation::NotFound);
            };
            let current = thread_from_row(&row)?;
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Existing {
                thread_id: current.id,
                generation: current.generation,
            });
        }

        let row = sqlx::query("SELECT * FROM threads WHERE root_turn_id = ?")
            .bind(root_turn_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::NotFound);
        };
        let current = thread_from_row(&row)?;
        let session_status =
            sqlx::query_scalar::<_, String>("SELECT status FROM sessions WHERE id = ?")
                .bind(session_id)
                .fetch_optional(&mut *tx)
                .await?;
        if session_status.as_deref() != Some("active") {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Rejected {
                current,
                reason: "归档或不存在的 Session 不能重启 DialogueTurn".to_string(),
            });
        }
        let principal_is_bound = sqlx::query_scalar::<_, i64>(
            r#"SELECT EXISTS(
                 SELECT 1 FROM session_principal_bindings
                 WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL
               )"#,
        )
        .bind(session_id)
        .bind(principal_id)
        .fetch_one(&mut *tx)
        .await?
            != 0;
        if !principal_is_bound {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Rejected {
                current,
                reason: format!(
                    "Principal '{}' 未绑定到 Session '{}'，拒绝重启 DialogueTurn",
                    principal_id, session_id
                ),
            });
        }
        if current.revision != request.expected_thread_revision {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Conflict { current });
        }
        let retryable_execution = current.kind == ThreadKind::Execution
            && current.supervision.supervisor_kind == ThreadSupervisorKind::Runtime
            && current.supervision.parent_thread_id.is_none()
            && current.supervision.thread_group_id.is_none()
            && current.supervision.origin_evaluation_id.is_none();
        let rejected = if current.kind != ThreadKind::DialogueTurn && !retryable_execution {
            Some(
                "只有 DialogueTurn 或 Runtime 直接监督的根 Execution Thread 可以原位重试"
                    .to_string(),
            )
        } else if !current.lifecycle.is_terminal() {
            Some("Thread 尚未进入终态".to_string())
        } else if current.context_id != context_id || current.session_id != session_id {
            Some("Retry Event 与 DialogueTurn route 不一致".to_string())
        } else if current.result_event_id.as_deref()
            != Some(request.expected_result_event_id.as_str())
        {
            Some("Thread 的当前结果已经变化".to_string())
        } else {
            None
        };
        if let Some(reason) = rejected {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Rejected { current, reason });
        }
        let result_event =
            stored_event_in_transaction(&mut tx, &request.expected_result_event_id, context_id)
                .await?;
        if !result_event.as_ref().is_some_and(|event| {
            event.topic == "chat/reply" && event.payload.get("runtime_failure_kind").is_some()
        }) {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Rejected {
                current,
                reason: "只有 Runtime 失败回复可以原位重试".to_string(),
            });
        }
        let result_event = result_event.expect("Runtime failure result was checked above");
        let target_recovery_failure = result_event
            .payload
            .get("runtime_failure_kind")
            .and_then(JsonValue::as_str)
            == Some("execution_target_required")
            && result_event
                .payload
                .get("physical_action_started")
                .and_then(JsonValue::as_bool)
                == Some(false);
        let recovery_target_id = request.recovery_target_id.as_deref();
        if target_recovery_failure && recovery_target_id.is_none() {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Rejected {
                current,
                reason: "连接并选择在线 Execution Target 后才能继续此任务".to_string(),
            });
        }
        if !target_recovery_failure && recovery_target_id.is_some() {
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Rejected {
                current,
                reason: "只有尚未开始物理动作的 Execution Target 预检失败可以更换 Target"
                    .to_string(),
            });
        }
        if let Some(target_id) = recovery_target_id {
            if current.target_id.as_deref().is_some_and(|bound| {
                bound != target_id && bound != crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
            }) {
                tx.commit().await?;
                return Ok(DialogueTurnRetryMutation::Rejected {
                    current,
                    reason: "已在其他 Execution Target 上开始过的 Thread 不能改绑".to_string(),
                });
            }
            let target = sqlx::query(
                "SELECT owner_principal_id, status FROM execution_targets WHERE id = ?",
            )
            .bind(target_id)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(target) = target else {
                tx.commit().await?;
                return Ok(DialogueTurnRetryMutation::Rejected {
                    current,
                    reason: format!("Execution Target '{target_id}' 不存在"),
                });
            };
            let owner: Option<String> = target.try_get("owner_principal_id")?;
            let status: String = target.try_get("status")?;
            if owner.as_deref().is_some_and(|owner| owner != principal_id) {
                tx.commit().await?;
                return Ok(DialogueTurnRetryMutation::Rejected {
                    current,
                    reason: format!("Principal '{principal_id}' 无权使用 Target '{target_id}'"),
                });
            }
            if status != "online" {
                tx.commit().await?;
                return Ok(DialogueTurnRetryMutation::Rejected {
                    current,
                    reason: format!("Execution Target '{target_id}' 当前不在线"),
                });
            }
        }
        // A runtime-failure reply is already the authoritative terminal
        // outcome for this generation.  Current writers terminalize the
        // Activation in that same commit.  Keep this bounded update only as a
        // migration fence for rows produced by pre-kernel binaries.
        sqlx::query(
            r#"UPDATE thread_activations
               SET revision = revision + 1, status = 'cancelled',
                   claimed_by = NULL, lease_expires_at = NULL, updated_at = ?
               WHERE root_turn_id = ? AND generation = ?
                 AND status IN ('queued', 'running')"#,
        )
        .bind(&now)
        .bind(root_turn_id)
        .bind(i64::try_from(current.generation)?)
        .execute(&mut *tx)
        .await?;
        let generation = current.generation.saturating_add(1);
        let generation_i64 = i64::try_from(generation)
            .map_err(|_| "DialogueTurn generation 超出 SQLite INTEGER 范围")?;
        let updated = sqlx::query(
            r#"UPDATE threads
               SET revision = revision + 1, generation = ?, status = 'open',
                   result_text = NULL, result_event_id = NULL,
                   delivery_status = 'none', delivery_event_id = NULL,
                   target_id = ?,
                   updated_at = ?
               WHERE id = ? AND revision = ?"#,
        )
        .bind(generation_i64)
        .bind(recovery_target_id.or(current.target_id.as_deref()))
        .bind(&now)
        .bind(&current.id)
        .bind(expected_revision)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            let row = sqlx::query("SELECT * FROM threads WHERE id = ?")
                .bind(&current.id)
                .fetch_one(&mut *tx)
                .await?;
            let current = thread_from_row(&row)?;
            tx.commit().await?;
            return Ok(DialogueTurnRetryMutation::Conflict { current });
        }
        sqlx::query("DELETE FROM thread_outcomes WHERE thread_id = ?")
            .bind(&current.id)
            .execute(&mut *tx)
            .await?;
        append_event_idempotent_in_transaction(&mut tx, &request.event).await?;
        append_direct_thread_signal_in_transaction(&mut tx, &request.event, &current.id).await?;
        tx.commit().await?;
        Ok(DialogueTurnRetryMutation::Accepted {
            thread_id: current.id,
            generation,
        })
    }
}
