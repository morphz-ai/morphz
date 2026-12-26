use super::*;
use crate::orchestrator::context::cognitive_version::{sqlite as branch, writable, writable_index};

#[async_trait::async_trait]
impl EventStore for SqliteStore {
    async fn prior_recall_end(
        &self,
        read: &crate::memory::PriorRecall<'_>,
    ) -> Result<Option<usize>, Box<dyn std::error::Error + Send + Sync>> {
        if read.visibility.is_some() {
            return Ok(None);
        }
        let end: Option<i64> = sqlx::query_scalar(
            "SELECT MAX(json_extract(payload,'$.recall_page.end'))
            FROM events e
            WHERE e.context_id=?1 AND e.thread_id=?2 AND e.root_turn_id=?3
              AND e.type='tool_output' AND e.topic='chat/tool_output'
              AND e.rowid<=?4 AND json_extract(payload,'$.recall_page.id')=?5
              AND json_extract(payload,'$.recall_page.start')<=?6 AND json_extract(payload,'$.recall_page.end')>=?7
              AND EXISTS(SELECT 1 FROM thread_activations a WHERE a.id=?8
                  AND a.session_id=e.session_id AND a.context_id=e.context_id AND a.root_turn_id=e.root_turn_id
                  AND json_extract(payload, '$.thread_generation')=a.generation)"
        )
            .bind(read.context)
            .bind(&read.route.thread_id)
            .bind(&read.route.root_turn_id)
            .bind(i64::try_from(read.through)?)
            .bind(read.reference)
            .bind(i64::try_from(read.offset)?)
            .bind(i64::try_from(read.end)?)
            .bind(&read.route.activation_id)
            .fetch_one(&self.pool).await?;
        Ok(end.map(usize::try_from).transpose()?)
    }

    async fn turn_selections(
        &self,
        activation: &crate::memory::ThreadActivationRecord,
        thread: &str,
        through: u64,
    ) -> Result<Option<(usize, usize)>, Box<dyn std::error::Error + Send + Sync>> {
        // Indexed by (context, thread, type, topic, sequence). Read only
        // compact selection receipts, never model prompts or tool bodies.
        let (attempts, maintenance): (i64, i64) = sqlx::query_as(
            r#"SELECT COUNT(*), COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM json_each(payload,'$.calls') c
                          WHERE json_extract(c.value,'$.name')='context_tx'))
               FROM events WHERE context_id=? AND thread_id=?
               AND type='runtime_control' AND topic='runtime/tool_calls_selected'
               AND session_id=? AND root_turn_id=?
               AND json_extract(payload,'$.thread_generation')=? AND rowid<=?"#,
        )
        .bind(&activation.context_id)
        .bind(thread)
        .bind(&activation.session_id)
        .bind(&activation.root_turn_id)
        .bind(i64::try_from(activation.generation)?)
        .bind(i64::try_from(through)?)
        .fetch_one(&self.pool)
        .await?;
        Ok(Some((
            usize::try_from(attempts)?,
            usize::try_from(maintenance)?,
        )))
    }

    async fn recall_replies(
        &self,
        read: &crate::memory::recall_replies::RecallReplyRead<'_>,
    ) -> Result<
        Vec<crate::memory::recall_replies::RecallReply>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::recall_replies::sqlite(&self.pool, read).await
    }

    async fn mind_source_sequences(
        &self,
        context_id: &str,
        ids: &[String],
        through: u64,
        visibility: Option<String>,
    ) -> Result<Vec<(String, u64)>, Box<dyn std::error::Error + Send + Sync>> {
        if visibility.is_some() || ids.len() > 256 || ids.iter().any(|id| id.len() > 512) {
            return Err("Invalid SQLite source reference page".into());
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "SELECT e.id,e.rowid AS sequence FROM json_each(?) AS src
             CROSS JOIN events AS e ON e.id=src.value
             WHERE e.context_id=? AND e.rowid<=? AND (
               (e.type='session_message' AND e.topic='chat/user_message') OR
               (e.type='user_message' AND e.topic='chat/user_message') OR
               (e.type='agent_call' AND e.topic='chat/reply') OR
               (e.type='tool_output' AND e.topic='chat/tool_output' AND
                COALESCE(json_extract(e.payload,'$.tool_name'),'') <> 'context_tx')
             ) LIMIT 256",
        )
        .bind(serde_json::to_string(ids)?)
        .bind(context_id)
        .bind(i64::try_from(through).unwrap_or(i64::MAX))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .filter_map(|r| {
                Some((
                    r.get("id"),
                    u64::try_from(r.get::<i64, _>("sequence")).ok()?,
                ))
            })
            .collect())
    }

    async fn get_thread_cache_usage(
        &self,
        context: &str,
        thread: &str,
    ) -> Result<
        crate::memory::thread_cache::ThreadCacheUsage,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        crate::memory::thread_cache::sqlite(&self.pool, context, thread).await
    }

    async fn event_input_previews(
        &self,
        context: &str,
        ids: &[String],
    ) -> Result<Vec<(String, String)>, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::event_tail::input_previews!(sqlx::Sqlite, &self.pool, context, ids, false)
    }
    fn committed_event_hint(&self) {
        if let Some(database) = self.event_database_path.as_deref() {
            if let Err(error) = crate::memory::event_changes::publish_committed(database) {
                tracing::warn!(%error, event_code="memory.sqlite.event_post_commit_hint_failed", "SQLite commit succeeded but its native post-commit hint failed; local subscribers retain the durable cursor");
            }
        }
        if let Some(changes) = self.event_changes.lock().unwrap().as_ref() {
            changes.committed();
        }
    }
    async fn event_tail_checkpoint(
        &self,
    ) -> Result<crate::memory::event_tail::EventTailCursor, Box<dyn std::error::Error + Send + Sync>>
    {
        let sequence: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(rowid),0) FROM events")
            .fetch_one(&self.pool)
            .await?;
        Ok(crate::memory::event_tail::EventTailCursor {
            sequence: u64::try_from(sequence)?,
            transactions: Vec::new(),
        })
    }
    async fn read_event_tail_page(
        &self,
        cursor: &crate::memory::event_tail::EventTailCursor,
        limit: usize,
    ) -> Result<crate::memory::event_tail::EventTailPage, Box<dyn std::error::Error + Send + Sync>>
    {
        use crate::memory::event_tail::*;
        validate(cursor, limit)?;
        if !cursor.transactions.is_empty() {
            return Err("Event cursor backend changed".into());
        }
        let mut rows = sqlx::query(
            "SELECT id,rowid AS sequence FROM events WHERE rowid>? ORDER BY rowid LIMIT ?",
        )
        .bind(i64::try_from(cursor.sequence)?)
        .bind((limit + 1) as i64)
        .fetch_all(&self.pool)
        .await?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let mut next = cursor.clone();
        let mut records = Vec::new();
        for row in rows {
            let id: String = row.get("id");
            if id.len() > 512 {
                return Err("Event locator exceeds byte budget".into());
            }
            let sequence = u64::try_from(row.get::<i64, _>("sequence"))?;
            next.sequence = sequence;
            records.push(EventLocator { id, sequence });
        }
        Ok(EventTailPage {
            records,
            next,
            has_more,
        })
    }

    fn subscribe_event_changes(
        &self,
    ) -> Result<tokio::sync::watch::Receiver<u64>, Box<dyn std::error::Error + Send + Sync>> {
        let mut changes = self
            .event_changes
            .lock()
            .map_err(|_| "SQLite Event notification lock poisoned")?;
        if changes.is_none() {
            *changes = Some(crate::memory::event_changes::SqliteEventChanges::new(
                self.event_database_path.as_deref(),
            )?);
        }
        Ok(changes.as_ref().unwrap().subscribe())
    }
    async fn append(&self, ev: Event) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.append_batch(vec![EventAppend { event: ev }]).await
    }

    async fn append_to_thread(
        &self,
        ev: Event,
        thread_id: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut contention_retries = 0u64;
        let mut retry_delay = std::time::Duration::from_millis(25);
        loop {
            let result = async {
                let mut tx = self.pool.begin().await?;
                append_event_idempotent_in_transaction(&mut tx, &ev).await?;
                append_direct_thread_signal_in_transaction(&mut tx, &ev, thread_id).await?;
                tx.commit().await?;
                Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
            }
            .await;
            match result {
                Ok(()) => {
                    self.committed_event_hint();
                    return Ok(());
                }
                Err(error) if is_transient_storage_contention(error.as_ref()) => {
                    contention_retries = contention_retries.saturating_add(1);
                    if contention_retries == 1 || contention_retries.is_power_of_two() {
                        tracing::warn!(
                            event_id = %ev.id,
                            thread_id,
                            contention_retries,
                            delay_ms = retry_delay.as_millis(),
                            error = %error,
                        event_code = "memory.sqlite.direct_thread_signal.store_slot_waiting",
                        "Direct Thread Signal is waiting for a SQLite write slot; retaining and retrying the same Event and Signal"
                        );
                    }
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(std::time::Duration::from_secs(1));
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn append_batch(
        &self,
        entries: Vec<EventAppend>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        for entry in &entries {
            append_event_idempotent_in_transaction(&mut tx, &entry.event).await?;
        }
        tx.commit().await?;
        self.committed_event_hint();
        Ok(())
    }

    async fn event_session_points(
        &self,
        context_id: &str,
        event_ids: &[String],
    ) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
        if event_ids.is_empty() {
            return Ok(Vec::new());
        }
        if event_ids.len() > 500 {
            return Err("Event candidate budget exceeded".into());
        }
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT DISTINCT COALESCE(session_id,json_extract(payload,'$.session_id')) AS session_id FROM events WHERE COALESCE(context_id,json_extract(payload,'$.context_id'))=",
        );
        query
            .push_bind(context_id)
            .push(" AND COALESCE(session_id,json_extract(payload,'$.session_id')) IS NOT NULL AND id IN (");
        {
            let mut ids = query.separated(",");
            for id in event_ids {
                ids.push_bind(id);
            }
        }
        query.push(") LIMIT 500");
        let rows = query.build().fetch_all(&self.pool).await?;
        Ok(rows.iter().map(|row| row.get("session_id")).collect())
    }

    async fn query(
        &self,
        filter: QueryFilter,
    ) -> Result<Vec<Event>, Box<dyn std::error::Error + Send + Sync>> {
        let branch_context = filter
            .context_id
            .as_ref()
            .filter(|id| writable::is_branch(id))
            .cloned();
        if filter.event_visibility_snapshot.is_some() {
            return Err(
                "a PostgreSQL Event visibility snapshot cannot be evaluated by SQLite".into(),
            );
        }
        let forward_by_sequence = filter.after_sequence.is_some();
        let mut builder = QueryBuilder::new(
            "SELECT rowid AS event_sequence, id, timestamp, actor, type, topic, payload FROM ",
        );
        builder
            .push(sqlite_event_query_source(&filter))
            .push(" WHERE 1=1");

        if filter.main_presentation_only {
            builder.push(" AND main_presentation = 1");
        }
        if let Some(lane) = filter.lane_id.as_ref() {
            builder.push(" AND lane_id = ").push_bind(lane);
        }
        if filter.main_conversation_only {
            let topics = crate::sdk::conversation_event_topics()
                .iter()
                .map(|topic| format!("'{topic}'"))
                .collect::<Vec<_>>()
                .join(",");
            builder.push(format!(
                " AND main_presentation = 1 AND topic IN ({topics})"
            ));
        }
        if let Some(event_id) = filter.event_id {
            builder.push(" AND id = ");
            builder.push_bind(event_id);
        }
        if !filter.event_ids.is_empty() {
            builder.push(" AND id IN (");
            let mut separated = builder.separated(", ");
            for event_id in &filter.event_ids {
                separated.push_bind(event_id);
            }
            builder.push(")");
        }
        if !filter.excluded_event_ids.is_empty() {
            builder.push(" AND id NOT IN (");
            let mut separated = builder.separated(", ");
            for event_id in &filter.excluded_event_ids {
                separated.push_bind(event_id);
            }
            builder.push(")");
        }

        if let Some(sequence) = filter.sequence {
            builder.push(" AND rowid = ");
            builder.push_bind(i64::try_from(sequence).unwrap_or(i64::MAX));
        }

        if let Some(context_id) = filter.context_id {
            builder.push(" AND context_id = ");
            builder.push_bind(context_id);
        }

        if let Some(session_id) = filter.session_id {
            builder.push(" AND session_id = ");
            builder.push_bind(session_id);
        } else if !filter.session_ids.is_empty() {
            builder.push(" AND (");
            if filter.include_context_wide {
                builder.push("session_id IS NULL OR ");
            }
            builder.push("session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in &filter.session_ids {
                separated.push_bind(session_id);
            }
            builder.push("))");
        } else if filter.include_context_wide {
            builder.push(" AND session_id IS NULL");
        }

        if let Some(after_sequence) = filter.after_sequence {
            builder.push(" AND rowid > ");
            builder.push_bind(i64::try_from(after_sequence).unwrap_or(i64::MAX));
        }

        if let Some(before_sequence) = filter.before_sequence {
            builder.push(" AND rowid < ");
            builder.push_bind(i64::try_from(before_sequence).unwrap_or(i64::MAX));
        }

        if let Some(through_sequence) = filter.through_sequence {
            builder.push(" AND rowid <= ");
            builder.push_bind(i64::try_from(through_sequence).unwrap_or(i64::MAX));
        }

        if let Some(st) = filter.start_time {
            builder.push(" AND timestamp >= ");
            builder.push_bind(st.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        }
        if let Some(et) = filter.end_time {
            builder.push(" AND timestamp <= ");
            builder.push_bind(et.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        }

        if !filter.actors.is_empty() {
            builder.push(" AND actor IN (");
            let mut separated = builder.separated(", ");
            for actor in &filter.actors {
                separated.push_bind(actor);
            }
            builder.push(")");
        }

        if !filter.types.is_empty() {
            builder.push(" AND type IN (");
            let mut separated = builder.separated(", ");
            for t in &filter.types {
                separated.push_bind(t);
            }
            builder.push(")");
        }

        if let Some(topic) = filter.topic {
            if topic != "*" {
                if topic.ends_with("/*") {
                    let prefix = &topic[..topic.len() - 2];
                    let (lower, upper) = sqlite_topic_prefix_bounds(prefix);
                    builder
                        .push(" AND topic >= ")
                        .push_bind(lower)
                        .push(" AND topic < ")
                        .push_bind(upper);
                } else {
                    builder.push(" AND topic = ");
                    builder.push_bind(topic);
                }
            }
        }

        if !filter.topics.is_empty() {
            builder.push(" AND topic IN (");
            let mut separated = builder.separated(", ");
            for topic in &filter.topics {
                separated.push_bind(topic);
            }
            builder.push(")");
        }

        for topic in filter.excluded_topics {
            if topic == "*" {
                builder.push(" AND 0=1");
            } else if topic.ends_with("/*") {
                let prefix = &topic[..topic.len() - 2];
                let (lower, upper) = sqlite_topic_prefix_bounds(prefix);
                builder
                    .push(" AND NOT (topic >= ")
                    .push_bind(lower)
                    .push(" AND topic < ")
                    .push_bind(upper)
                    .push(")");
            } else {
                builder.push(" AND topic != ");
                builder.push_bind(topic);
            }
        }

        if let Some(thread_id) = filter.thread_id {
            builder.push(" AND thread_id = ");
            builder.push_bind(thread_id);
        }
        if let Some(activation_id) = filter.activation_id {
            builder.push(" AND activation_id = ");
            builder.push_bind(activation_id);
        }
        if let Some(root_turn_id) = filter.root_turn_id {
            builder.push(" AND root_turn_id = ");
            builder.push_bind(root_turn_id);
        }
        if let Some(attempt_id) = filter.attempt_id {
            builder.push(" AND json_extract(payload, '$.attempt_id') = ");
            builder.push_bind(attempt_id);
        }
        if let Some(objective_id) = filter.objective_id {
            builder.push(" AND objective_id = ");
            builder.push_bind(objective_id);
        }

        let latest_k = filter.latest_k;
        if latest_k.is_some() {
            // An Event tail is defined by immutable append sequence, never by
            // producer timestamps (which can be stale or arrive out of order).
            // Limit that physical tail in SQLite, then restore append order
            // below.
            builder.push(" ORDER BY rowid DESC");
        } else if forward_by_sequence {
            // Incremental consumers advance a physical append cursor. Producer
            // timestamps may arrive out of order, so timestamp ordering plus
            // LIMIT can skip unseen rows when the caller advances its cursor.
            builder.push(" ORDER BY rowid ASC");
        } else {
            // Sort by ascending timestamp, then by physical rowid insertion order for ties.
            builder.push(" ORDER BY timestamp ASC, rowid ASC");
        }

        if let Some(top_k) = latest_k.or(filter.top_k) {
            builder.push(" LIMIT ");
            builder.push_bind(top_k as i64);
        }

        let query = builder.build();
        let rows = query.fetch_all(&self.pool).await?;

        let mut events = Vec::new();
        for row in rows {
            let sequence: i64 = row.get("event_sequence");
            let id: String = row.get("id");
            let timestamp_str: String = row.get("timestamp");
            let actor: String = row.get("actor");
            let event_type: String = row.get("type");
            let topic: String = row.get("topic");
            let payload_str: String = row.get("payload");

            let payload: serde_json::Map<String, JsonValue> = serde_json::from_str(&payload_str)?;
            let timestamp = parse_time(&timestamp_str);

            events.push(Event {
                id,
                sequence: u64::try_from(sequence).ok(),
                timestamp,
                actor,
                event_type,
                topic,
                payload,
            });
        }

        if latest_k.is_some() {
            events.reverse();
        }

        if let Some(ctx) = &branch_context {
            if events
                .iter()
                .any(|e| e.topic == "context/projected_observation")
            {
                branch::hydrate(&mut *self.pool.acquire().await?, ctx, &mut events).await?;
            }
        }
        Ok(events)
    }

    async fn read_prompt_cache_events(
        &self,
        read: crate::memory::prompt_cache_page::PromptCacheRead<'_>,
    ) -> Result<Option<Vec<Event>>, Box<dyn std::error::Error + Send + Sync>> {
        if read.visibility_snapshot.is_some() {
            return Err(
                "a PostgreSQL cache visibility snapshot cannot be evaluated by SQLite".into(),
            );
        }
        use crate::memory::prompt_cache_page::{sqlite_query, Chunks};
        use futures_util::TryStreamExt;
        let mut read = read;
        let mut chunks = Chunks::default();
        loop {
            let mut query = sqlite_query(read);
            let mut rows = query.build().fetch(&self.pool);
            while let Some(row) = rows.try_next().await? {
                if row.try_get::<i64, _>("fits")? == 0 {
                    return Ok(None);
                }
                let Some(sequence) = row.try_get::<Option<i64>, _>("sequence")? else {
                    continue;
                };
                let Some(payload) = chunks.push(
                    sequence,
                    row.try_get("pos")?,
                    row.try_get("bytes")?,
                    row.try_get::<&[u8], _>("payload")?,
                )?
                else {
                    continue;
                };
                chunks.events.push(Event {
                    id: row.try_get("id")?,
                    sequence: Some(u64::try_from(sequence)?),
                    timestamp: parse_time(row.try_get::<&str, _>("timestamp")?),
                    actor: row.try_get("actor")?,
                    event_type: row.try_get("type")?,
                    topic: row.try_get("topic")?,
                    payload,
                });
            }
            if !chunks.advance(&mut read)? {
                break;
            }
        }
        Ok(chunks.finish())
    }

    async fn list_thread_event_sources(
        &self,
        context_id: &str,
        thread_ids: &[String],
        event_type: &str,
        topics: &[&str],
        per_thread_limit: usize,
    ) -> Result<Vec<Event>, Box<dyn std::error::Error + Send + Sync>> {
        let pairs = crate::memory::thread_sources::pairs(thread_ids, topics);
        let limit = per_thread_limit.clamp(1, 129);
        let mut sources = crate::memory::thread_sources::Sources::new(limit);
        for batch in pairs.chunks(crate::memory::thread_sources::PAIR_BATCH) {
            let mut builder = sqlite_thread_source_query(context_id, batch, event_type, limit);
            let rows = builder.build().fetch_all(&self.pool).await?;
            for row in rows {
                let sequence: i64 = row.get("event_sequence");
                let payload: String = row.get("payload");
                let timestamp: String = row.get("timestamp");
                sources.insert(
                    row.get("thread_id"),
                    sequence,
                    Event {
                        id: row.get("id"),
                        sequence: u64::try_from(sequence).ok(),
                        timestamp: parse_time(&timestamp),
                        actor: row.get("actor"),
                        event_type: row.get("type"),
                        topic: row.get("topic"),
                        payload: serde_json::from_str(&payload)?,
                    },
                );
            }
        }
        Ok(sources.finish())
    }

    async fn backfill_causal_projection_for_thread(
        &self,
        context_id: &str,
        session_id: &str,
        thread_id: &str,
        topic: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        // Existing Event payloads remain immutable.  The mutable causal
        // columns are only a query projection.  Most importantly, a
        // Dashboard read must never hold SQLite's single Writer while it
        // rewrites an unbounded legacy history: that used to block durable
        // outcomes, timers and Recall for the full busy timeout.
        //
        // Each inspection therefore migrates at most one small batch.  Until
        // all rows have crossed the projection boundary, later polls continue
        // where the previous one stopped.  The completion marker is written
        // only after the transaction proves that no matching legacy row
        // remains; a crash can at worst repeat one idempotent batch.
        const BACKFILL_BATCH_SIZE: i64 = 32;
        let filled = sqlx::query_scalar::<_, i64>(
            r#"SELECT COUNT(*) FROM event_causal_projection_backfills
               WHERE context_id = ? AND session_id = ? AND thread_id = ? AND topic = ?"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(thread_id)
        .bind(topic)
        .fetch_one(&self.pool)
        .await?;
        if filled > 0 {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        let updated = sqlx::query(
            r#"UPDATE events
               SET thread_id = COALESCE(
                       thread_id,
                       json_extract(payload, '$.thread_id'),
                       json_extract(payload, '$.route.thread_id')
                   ),
                   activation_id = COALESCE(
                       activation_id,
                       json_extract(payload, '$.activation_id'),
                       json_extract(payload, '$.route.activation_id')
                   ),
                   root_turn_id = COALESCE(
                       root_turn_id,
                       json_extract(payload, '$.root_turn_id'),
                       json_extract(payload, '$.route.root_turn_id')
                   ),
                   objective_id = COALESCE(
                       objective_id,
                       json_extract(payload, '$.objective_id'),
                       json_extract(payload, '$.route.objective_id')
                   )
               WHERE rowid IN (
                   SELECT rowid FROM events
                   WHERE context_id = ? AND session_id = ? AND topic = ?
                     AND thread_id IS NULL
                     AND COALESCE(
                           json_extract(payload, '$.thread_id'),
                           json_extract(payload, '$.route.thread_id')
                       ) = ?
                   ORDER BY rowid
                   LIMIT ?
               )"#,
        )
        .bind(context_id)
        .bind(session_id)
        .bind(topic)
        .bind(thread_id)
        .bind(BACKFILL_BATCH_SIZE)
        .execute(&mut *tx)
        .await?;
        // Fewer rows than the batch limit proves exhaustion without another
        // unbounded JSON scan while the Writer is held.  Exactly-full final
        // batches need one harmless zero-row poll before receiving the marker.
        let complete = updated.rows_affected() < BACKFILL_BATCH_SIZE as u64;
        if complete {
            sqlx::query(
                r#"INSERT OR IGNORE INTO event_causal_projection_backfills
                   (context_id, session_id, thread_id, topic, completed_at)
                   VALUES (?, ?, ?, ?, ?)"#,
            )
            .bind(context_id)
            .bind(session_id)
            .bind(thread_id)
            .bind(topic)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        if updated.rows_affected() > 0 {
            tracing::debug!(
                context_id,
                session_id,
                thread_id,
                topic,
                rows = updated.rows_affected(),
                complete,
                event_code = "memory.sqlite.event_causal_projection.backfilled",
                "Backfilled the bounded Event causal projection"
            );
        }
        Ok(())
    }

    async fn list_attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = ?
               ORDER BY acknowledged_at DESC, event_sequence DESC"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(AttentionAcknowledgementRecord {
                    event_id: row.get("event_id"),
                    event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                    context_id: row.get("context_id"),
                    key: row.get("key"),
                    source_kind: row.get("source_kind"),
                    source_id: row.get("source_id"),
                    source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                    acknowledged_by: row.get("acknowledged_by"),
                    rationale: row.get("rationale"),
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at")),
                })
            })
            .collect()
    }

    async fn get_attention_acknowledgement(
        &self,
        context_id: &str,
        key: &str,
    ) -> Result<Option<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>>
    {
        sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = ? AND key = ?"#,
        )
        .bind(context_id)
        .bind(key)
        .fetch_optional(&self.pool)
        .await?
        .map(|row| {
            Ok(AttentionAcknowledgementRecord {
                event_id: row.get("event_id"),
                event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                context_id: row.get("context_id"),
                key: row.get("key"),
                source_kind: row.get("source_kind"),
                source_id: row.get("source_id"),
                source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                acknowledged_by: row.get("acknowledged_by"),
                rationale: row.get("rationale"),
                acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at")),
            })
        })
        .transpose()
    }

    async fn list_attention_acknowledgements_bounded(
        &self,
        context_id: &str,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = ?
               ORDER BY acknowledged_at DESC, event_sequence DESC
               LIMIT ?"#,
        )
        .bind(context_id)
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(AttentionAcknowledgementRecord {
                    event_id: row.get("event_id"),
                    event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                    context_id: row.get("context_id"),
                    key: row.get("key"),
                    source_kind: row.get("source_kind"),
                    source_id: row.get("source_id"),
                    source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                    acknowledged_by: row.get("acknowledged_by"),
                    rationale: row.get("rationale"),
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at")),
                })
            })
            .collect()
    }

    async fn list_attention_acknowledgements_after(
        &self,
        context_id: &str,
        after_event_sequence: u64,
        limit: usize,
    ) -> Result<Vec<AttentionAcknowledgementRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            r#"SELECT event_id, event_sequence, context_id, key, source_kind, source_id,
                      source_revision, acknowledged_by, rationale, acknowledged_at
               FROM attention_acknowledgements
               WHERE context_id = ? AND event_sequence > ?
               ORDER BY event_sequence, key
               LIMIT ?"#,
        )
        .bind(context_id)
        .bind(i64::try_from(after_event_sequence)?)
        .bind(i64::try_from(limit)?)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(AttentionAcknowledgementRecord {
                    event_id: row.get("event_id"),
                    event_sequence: u64::try_from(row.get::<i64, _>("event_sequence"))?,
                    context_id: row.get("context_id"),
                    key: row.get("key"),
                    source_kind: row.get("source_kind"),
                    source_id: row.get("source_id"),
                    source_revision: u64::try_from(row.get::<i64, _>("source_revision"))?,
                    acknowledged_by: row.get("acknowledged_by"),
                    rationale: row.get("rationale"),
                    acknowledged_at: parse_time(&row.get::<String, _>("acknowledged_at")),
                })
            })
            .collect()
    }
}

pub(super) fn recall_kind_from_str(
    value: &str,
) -> Result<RecallDocumentKind, Box<dyn std::error::Error + Send + Sync>> {
    match value {
        "event" => Ok(RecallDocumentKind::Event),
        "frame" => Ok(RecallDocumentKind::Frame),
        other => Err(format!("未知 Recall document kind: {other}").into()),
    }
}

pub(super) async fn sqlite_recall_capability(
    pool: &SqlitePool,
) -> Result<RecallIndexCapability, Box<dyn std::error::Error + Send + Sync>> {
    let indexed = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recall_documents_fts'",
    )
    .fetch_one(pool)
    .await?
        > 0;
    Ok(RecallIndexCapability {
        mode: if indexed {
            crate::memory::LexicalSearchMode::SqliteFts5Segmented
        } else {
            crate::memory::LexicalSearchMode::ExactDocumentOnly
        },
        indexed,
        unicode_normalization: "nfkc+lowercase".to_string(),
        segmenter: crate::memory::RECALL_SEGMENTER.to_string(),
        detail: if indexed {
            "SQLite FTS5 unicode61 index over whole Runtime-segmented documents".to_string()
        } else {
            "SQLite FTS5 unavailable; exact Recall document id only".to_string()
        },
    })
}

/// Builds an FTS5 expression from already-segmented terms.
///
/// Every term is quoted, so FTS5 operators inside user text stay literal. A
/// phrase groups the terms into one quoted sequence and therefore requires
/// them to be adjacent; otherwise any distinct term may enter the candidate
/// set. Runtime-level coverage ranking removes weak one-word noise.
pub(super) fn sqlite_fts_query(terms: &[String], phrase: bool) -> String {
    let quoted = |term: &String| term.replace('"', "\"\"");
    if phrase {
        return format!(
            "\"{}\"",
            terms.iter().map(quoted).collect::<Vec<_>>().join(" ")
        );
    }
    let mut seen = std::collections::HashSet::new();
    terms
        .iter()
        .filter(|term| seen.insert(term.as_str()))
        .map(|term| format!("\"{}\"", quoted(term)))
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// Two indexed dependency ranges retain current waits and group diagnostics.
pub(super) fn sqlite_thread_projection_dependencies_query(
    owners: &[(String, i64)],
) -> QueryBuilder<'_, sqlx::Sqlite> {
    let mut query = QueryBuilder::new("WITH selected(owner_id,owner_generation) AS (");
    query.push_values(owners, |mut row, (id, generation)| {
        row.push_bind(id).push_bind(*generation);
    });
    query.push(") SELECT d.* FROM selected s CROSS JOIN scheduler_dependencies d INDEXED BY idx_scheduler_dependencies_owner \
        WHERE d.owner_kind='thread' AND d.owner_id=s.owner_id AND d.owner_generation=s.owner_generation AND d.status='pending' AND d.required=1 \
        UNION SELECT d.* FROM selected s CROSS JOIN scheduler_dependencies d INDEXED BY idx_scheduler_thread_pending_projection \
        WHERE d.owner_kind='thread' AND d.owner_id=s.owner_id AND d.status='pending' AND d.dependency_kind='thread_group' ORDER BY created_at,id");
    query
}

/// Each constant source pair owns its LIMIT before payloads are joined.
pub(super) fn sqlite_thread_source_query<'a>(
    context_id: &'a str,
    pairs: &'a [(String, String)],
    event_type: &'a str,
    limit: usize,
) -> QueryBuilder<'a, sqlx::Sqlite> {
    let mut builder = QueryBuilder::new("WITH selected_sources(thread_id,topic) AS (");
    builder.push_values(pairs, |mut row, (thread, topic)| {
        row.push_bind(thread.as_str()).push_bind(topic.as_str());
    });
    builder.push(") SELECT e.rowid AS event_sequence,e.thread_id,e.id,e.timestamp,e.actor,e.type,e.topic,e.payload \
        FROM selected_sources AS selected CROSS JOIN events AS e WHERE e.rowid IN (\
        SELECT rowid FROM events INDEXED BY idx_events_context_thread_type_topic WHERE context_id = ")
        .push_bind(context_id)
        .push(" AND thread_id = selected.thread_id AND type = ").push_bind(event_type)
        .push(" AND topic = selected.topic ORDER BY rowid DESC LIMIT ").push_bind(limit.clamp(1,129) as i64)
        .push(")");
    builder
}

pub(super) fn sqlite_event_query_source(filter: &QueryFilter) -> &'static str {
    // Recovery for one Activation must never walk the whole Session's append
    // index just to avoid sorting its two topic ranges. A point set must also
    // seek by identity: SQLite can otherwise prefer Context/time order and
    // walk its entire history to prove that a requested synthetic root is absent.
    // Sorting the returned point set is bounded by the requested identities.
    if filter.event_id.is_some() || !filter.event_ids.is_empty() {
        "events INDEXED BY sqlite_autoindex_events_1"
    } else if filter.activation_id.is_some() {
        "events INDEXED BY idx_events_activation_topic"
    } else if filter.session_id.is_some() && filter.lane_id.is_some() {
        "events INDEXED BY idx_events_lane_page"
    } else if filter.session_id.is_some() && filter.main_conversation_only {
        "events INDEXED BY idx_events_main_conversation"
    } else if filter.session_id.is_some() && filter.main_presentation_only {
        "events INDEXED BY idx_events_main_page"
    } else {
        "events"
    }
}

/// Topics are Runtime-owned slash-separated identifiers.  SQLite's default
/// case-insensitive `LIKE` does not reliably use the B-tree topic index, even
/// for a deterministic `prefix/*` query.  Encode the prefix as a binary range
/// instead: `["prefix/", "prefix/\\u{10ffff}")` is exact for a slash
/// segment and is indexable by `idx_events_topic` and the Context/topic
/// composite index.
pub(super) fn sqlite_topic_prefix_bounds(prefix: &str) -> (String, String) {
    let lower = format!("{prefix}/");
    let upper = format!("{lower}\u{10ffff}");
    (lower, upper)
}

#[derive(Debug)]
pub(super) struct SqliteRecallOutboxClaim {
    context_id: String,
    document_kind: RecallDocumentKind,
    document_id: String,
    generation: u64,
    document_json: String,
    claim_token: String,
}

pub(super) async fn claim_sqlite_recall_outbox(
    pool: &SqlitePool,
    worker_id: &str,
    limit: usize,
) -> Result<Vec<SqliteRecallOutboxClaim>, Box<dyn std::error::Error + Send + Sync>> {
    let now = Utc::now();
    let now_text = now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let lease_text =
        (now + chrono::Duration::seconds(30)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let candidates = sqlx::query(
        r#"SELECT context_id, document_kind, document_id, generation, document_json
           FROM recall_projection_outbox
           WHERE (status = 'pending' AND available_at <= ?)
              OR (status = 'processing' AND claim_expires_at <= ?)
           ORDER BY updated_at ASC, context_id, document_kind, document_id
           LIMIT ?"#,
    )
    .bind(&now_text)
    .bind(&now_text)
    .bind(i64::try_from(limit.clamp(1, 64))?)
    .fetch_all(pool)
    .await?;
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let mut tx = pool.begin().await?;
    let mut claimed = Vec::new();
    for (index, row) in candidates.into_iter().enumerate() {
        let context_id = row.get::<String, _>("context_id");
        let kind_text = row.get::<String, _>("document_kind");
        let document_id = row.get::<String, _>("document_id");
        let generation = u64::try_from(row.get::<i64, _>("generation"))?;
        let claim_token = format!("{worker_id}:{now_text}:{index}");
        let updated = sqlx::query(
            r#"UPDATE recall_projection_outbox
               SET status = 'processing', claimed_by = ?, claim_expires_at = ?, updated_at = ?
               WHERE context_id = ? AND document_kind = ? AND document_id = ?
                 AND generation = ?
                 AND ((status = 'pending' AND available_at <= ?)
                   OR (status = 'processing' AND claim_expires_at <= ?))"#,
        )
        .bind(&claim_token)
        .bind(&lease_text)
        .bind(&now_text)
        .bind(&context_id)
        .bind(&kind_text)
        .bind(&document_id)
        .bind(i64::try_from(generation)?)
        .bind(&now_text)
        .bind(&now_text)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 1 {
            claimed.push(SqliteRecallOutboxClaim {
                context_id,
                document_kind: recall_kind_from_str(&kind_text)?,
                document_id,
                generation,
                document_json: row.get("document_json"),
                claim_token,
            });
        }
    }
    tx.commit().await?;
    Ok(claimed)
}

pub(super) async fn materialize_sqlite_recall_claim(
    pool: &SqlitePool,
    claim: &SqliteRecallOutboxClaim,
) -> Result<Option<RecallDocument>, Box<dyn std::error::Error + Send + Sync>> {
    match claim.document_kind {
        RecallDocumentKind::Frame => Ok(Some(crate::memory::canonicalize_recall_document(
            serde_json::from_str(&claim.document_json)?,
        ))),
        RecallDocumentKind::Event => {
            let Some(row) = sqlx::query(
                r#"SELECT rowid AS event_sequence, id, timestamp, actor, type, topic, payload
                   FROM events WHERE id = ? AND context_id = ?"#,
            )
            .bind(&claim.document_id)
            .bind(&claim.context_id)
            .fetch_optional(pool)
            .await?
            else {
                return Ok(None);
            };
            let event = Event {
                id: row.get("id"),
                sequence: u64::try_from(row.get::<i64, _>("event_sequence")).ok(),
                timestamp: parse_time(&row.get::<String, _>("timestamp")),
                actor: row.get("actor"),
                event_type: row.get("type"),
                topic: row.get("topic"),
                payload: serde_json::from_str(&row.get::<String, _>("payload"))?,
            };
            if !crate::memory::event_has_recall_value(&event) {
                return Ok(None);
            }
            let retired = serde_json::from_str::<JsonValue>(&claim.document_json)?
                .get("retired")
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            Ok(Some(crate::memory::event_recall_document_with_retired(
                &event,
                &claim.context_id,
                event.sequence.unwrap_or_default(),
                retired,
            )))
        }
    }
}

pub(super) async fn finish_sqlite_recall_claim(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    claim: &SqliteRecallOutboxClaim,
    document: Option<&RecallDocument>,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    // A deferred SQLite transaction does not acquire the Writer until its
    // first mutation. Make that boundary explicit so diagnostics can separate
    // waiting for another Writer from the Recall/FTS work performed after the
    // lock has been acquired. The no-op assignment preserves the durable claim.
    let writer_wait_started = std::time::Instant::now();
    let current = sqlx::query(
        r#"UPDATE recall_projection_outbox SET updated_at = updated_at
           WHERE context_id = ? AND document_kind = ? AND document_id = ?
             AND generation = ? AND status = 'processing' AND claimed_by = ?"#,
    )
    .bind(&claim.context_id)
    .bind(claim.document_kind.as_str())
    .bind(&claim.document_id)
    .bind(i64::try_from(claim.generation)?)
    .bind(&claim.claim_token)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        == 1;
    let writer_wait = writer_wait_started.elapsed();
    if writer_wait >= std::time::Duration::from_millis(500) {
        tracing::warn!(
            context_id = %claim.context_id,
            document_kind = %claim.document_kind.as_str(),
            document_id = %claim.document_id,
            generation = claim.generation,
            writer_wait_ms = writer_wait.as_millis(),
                event_code = "memory.sqlite.recall_projection.writer_wait_slow",
                "Recall Projection waited too long for the SQLite Writer"
        );
    } else {
        tracing::debug!(
            context_id = %claim.context_id,
            document_kind = %claim.document_kind.as_str(),
            document_id = %claim.document_id,
            generation = claim.generation,
            writer_wait_ms = writer_wait.as_millis(),
                event_code = "memory.sqlite.recall_projection.writer_acquired",
                "Recall Projection acquired the SQLite Writer"
        );
    }
    if !current {
        return Ok(false);
    }
    if let Some(document) = document {
        upsert_recall_document_in_transaction(tx, document).await?;
    }
    sqlx::query(
        r#"DELETE FROM recall_projection_outbox
           WHERE context_id = ? AND document_kind = ? AND document_id = ?
             AND generation = ? AND claimed_by = ?"#,
    )
    .bind(&claim.context_id)
    .bind(claim.document_kind.as_str())
    .bind(&claim.document_id)
    .bind(i64::try_from(claim.generation)?)
    .bind(&claim.claim_token)
    .execute(&mut **tx)
    .await?;
    Ok(true)
}

#[async_trait::async_trait]
impl CognitiveClockStore for SqliteStore {
    async fn get_context_cognitive_clock(
        &self,
        context_id: &str,
    ) -> Result<ContextCognitiveClock, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            "SELECT tick, last_signal_batch_id, revision FROM context_cognitive_clocks WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_optional(&self.pool)
        .await?;
        match row {
            Some(row) => Ok(ContextCognitiveClock {
                context_id: context_id.to_string(),
                tick: u64::try_from(row.get::<i64, _>("tick"))?,
                last_signal_batch_id: row.get("last_signal_batch_id"),
                revision: u64::try_from(row.get::<i64, _>("revision"))?,
            }),
            None => Ok(ContextCognitiveClock {
                context_id: context_id.to_string(),
                tick: 0,
                last_signal_batch_id: None,
                revision: 0,
            }),
        }
    }
}

pub(super) fn push_sqlite_recall_residency_exclusions<'a>(
    query: &mut QueryBuilder<'a, Sqlite>,
    request: &'a RecallDocumentSearchRequest,
) {
    if !request.excluded_event_ids.is_empty() {
        query.push(" AND NOT (d.document_kind = 'event' AND d.document_id IN (");
        {
            let mut separated = query.separated(", ");
            for id in &request.excluded_event_ids {
                separated.push_bind(id);
            }
        }
        query.push("))");
    }
    if !request.excluded_frame_ids.is_empty() {
        query.push(" AND NOT (d.document_kind = 'frame' AND d.document_id IN (");
        {
            let mut separated = query.separated(", ");
            for id in &request.excluded_frame_ids {
                separated.push_bind(id);
            }
        }
        query.push("))");
    }
}

pub(super) fn push_sqlite_recall_visibility_boundary(
    query: &mut QueryBuilder<'_, Sqlite>,
    request: &RecallDocumentSearchRequest,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if request.event_visibility_snapshot.is_some() {
        return Err("a PostgreSQL Event visibility snapshot cannot be evaluated by SQLite".into());
    }
    // While upgrading old indexes, never rank or preview an obsolete
    // inference envelope. Exact reads remain available during re-projection.
    query.push(
        " AND (e.topic IS NULL OR e.topic <> 'chat/assistant_call' OR NOT EXISTS (\
        SELECT 1 FROM recall_projection_outbox o WHERE o.context_id=d.context_id \
        AND o.document_kind='event' AND o.document_id=d.document_id))",
    );
    match (request.through_sequence, request.through_mind_version) {
        (Some(event_sequence), Some(mind_version)) => {
            query.push(" AND ((d.document_kind = 'event' AND d.updated_sequence <= ");
            query.push_bind(i64::try_from(event_sequence)?);
            query.push(") OR (d.document_kind = 'frame' AND d.updated_sequence <= ");
            query.push_bind(i64::try_from(mind_version)?);
            query.push("))");
        }
        (Some(event_sequence), None) => {
            query.push(" AND (d.document_kind <> 'event' OR d.updated_sequence <= ");
            query.push_bind(i64::try_from(event_sequence)?);
            query.push(")");
        }
        (None, Some(mind_version)) => {
            query.push(" AND (d.document_kind <> 'frame' OR d.updated_sequence <= ");
            query.push_bind(i64::try_from(mind_version)?);
            query.push(")");
        }
        (None, None) => {}
    }
    Ok(())
}

#[async_trait::async_trait]
impl RecallProjectionStore for SqliteStore {
    async fn recall_index_capability(
        &self,
    ) -> Result<RecallIndexCapability, Box<dyn std::error::Error + Send + Sync>> {
        sqlite_recall_capability(&self.pool).await
    }

    async fn search_recall_documents(
        &self,
        context_id: &str,
        normalized_query: &str,
        limit: usize,
    ) -> Result<Vec<RecallSearchHit>, Box<dyn std::error::Error + Send + Sync>> {
        self.query_recall_documents(RecallDocumentSearchRequest {
            context_id: context_id.to_string(),
            normalized_query: Some(normalized_query.to_string()),
            start_time: None,
            end_time: None,
            before_sequence: None,
            through_sequence: None,
            through_mind_version: None,
            event_visibility_snapshot: None,
            excluded_event_ids: Vec::new(),
            excluded_frame_ids: Vec::new(),
            limit,
        })
        .await
    }

    async fn query_recall_documents(
        &self,
        request: RecallDocumentSearchRequest,
    ) -> Result<Vec<RecallSearchHit>, Box<dyn std::error::Error + Send + Sync>> {
        if request
            .start_time
            .zip(request.end_time)
            .is_some_and(|(start, end)| start >= end)
        {
            return Err("Recall start_time 必须早于 end_time".into());
        }
        let limit = request.limit.clamp(1, 100);
        let candidate_limit = (limit.saturating_mul(8)).clamp(64, 512);
        let capability = sqlite_recall_capability(&self.pool).await?;
        // The index stores Runtime-segmented terms, so the query has to be
        // segmented the same way or it cannot match the Projection. Every
        // term is indexable now: the previous three-character floor came from
        // the trigram tokenizer and silently dropped the most common Chinese
        // word form out of Recall.
        let normalized_query = request
            .normalized_query
            .as_deref()
            .map(str::trim)
            .filter(|query| !query.is_empty());
        let (requested, phrase) = normalized_query
            .map(crate::memory::recall_phrase_request)
            .unwrap_or(("", false));
        let terms = crate::memory::segment_recall_terms(requested);
        let use_fts = capability.indexed && !terms.is_empty();
        let chronological = request.start_time.is_some()
            || request.end_time.is_some()
            || request.before_sequence.is_some()
            || normalized_query.is_none();
        let start_time = request
            .start_time
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let end_time = request
            .end_time
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
        let rows = if use_fts {
            let expression = sqlite_fts_query(&terms, phrase);
            let mut query = QueryBuilder::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired,
                          d.preview, d.searchable_text, "#,
            );
            query.push("d.updated_sequence, e.timestamp, CASE WHEN d.document_id = ");
            query.push_bind(normalized_query.unwrap_or_default());
            query.push(" THEN 1000000.0 ELSE 1.0 END AS score");
            query.push(
                r#" FROM recall_documents_fts
                   JOIN recall_documents d
                     ON d.fts_rowid = recall_documents_fts.rowid
                   LEFT JOIN events e ON d.document_kind = 'event'
                    AND e.id = d.document_id AND e.context_id = d.context_id
                   WHERE recall_documents_fts MATCH "#,
            );
            query.push_bind(expression);
            query.push(" AND d.context_id = ");
            query.push_bind(&request.context_id);
            if let Some(start_time) = &start_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp >= ");
                query.push_bind(start_time);
            }
            if let Some(end_time) = &end_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp < ");
                query.push_bind(end_time);
            }
            if let Some(before_sequence) = request.before_sequence {
                query.push(" AND d.updated_sequence < ");
                query.push_bind(i64::try_from(before_sequence)?);
            }
            push_sqlite_recall_visibility_boundary(&mut query, &request)?;
            push_sqlite_recall_residency_exclusions(&mut query, &request);
            if chronological {
                query.push(" ORDER BY d.updated_sequence DESC, d.document_id ASC");
            } else {
                query.push(" ORDER BY (d.document_id = ");
                query.push_bind(normalized_query.unwrap_or_default());
                query.push(") DESC, d.updated_sequence DESC, d.document_id ASC");
            }
            query.push(" LIMIT ");
            query.push_bind(i64::try_from(candidate_limit)?);
            query.build().fetch_all(&self.pool).await?
        } else if normalized_query.is_none() {
            let mut query = QueryBuilder::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired,
                          d.preview, d.searchable_text, d.updated_sequence, e.timestamp,
                          1.0 AS score
                   FROM recall_documents d
                   JOIN events e ON e.id = d.document_id AND e.context_id = d.context_id
                   WHERE d.context_id = "#,
            );
            query.push_bind(&request.context_id);
            query.push(" AND d.document_kind = 'event'");
            if let Some(start_time) = &start_time {
                query.push(" AND e.timestamp >= ");
                query.push_bind(start_time);
            }
            if let Some(end_time) = &end_time {
                query.push(" AND e.timestamp < ");
                query.push_bind(end_time);
            }
            if let Some(before_sequence) = request.before_sequence {
                query.push(" AND d.updated_sequence < ");
                query.push_bind(i64::try_from(before_sequence)?);
            }
            push_sqlite_recall_visibility_boundary(&mut query, &request)?;
            push_sqlite_recall_residency_exclusions(&mut query, &request);
            query.push(" ORDER BY d.updated_sequence DESC, d.document_id ASC LIMIT ");
            query.push_bind(i64::try_from(limit)?);
            query.build().fetch_all(&self.pool).await?
        } else {
            let normalized_query = normalized_query.unwrap_or_default();
            let mut query = QueryBuilder::new(
                r#"SELECT d.document_kind, d.document_id, d.revision, d.retired, d.preview,
                          d.searchable_text, d.updated_sequence, e.timestamp,
                          CASE WHEN d.document_id = "#,
            );
            query.push_bind(normalized_query);
            query.push(
                r#" THEN 1000000.0 ELSE 1.0 END AS score
                   FROM recall_documents d
                   LEFT JOIN events e ON d.document_kind = 'event'
                    AND e.id = d.document_id AND e.context_id = d.context_id
                   WHERE d.context_id = "#,
            );
            query.push_bind(&request.context_id);
            query.push(" AND d.document_id = ");
            query.push_bind(normalized_query);
            if let Some(start_time) = &start_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp >= ");
                query.push_bind(start_time);
            }
            if let Some(end_time) = &end_time {
                query.push(" AND d.document_kind = 'event' AND e.timestamp < ");
                query.push_bind(end_time);
            }
            if let Some(before_sequence) = request.before_sequence {
                query.push(" AND d.updated_sequence < ");
                query.push_bind(i64::try_from(before_sequence)?);
            }
            push_sqlite_recall_visibility_boundary(&mut query, &request)?;
            push_sqlite_recall_residency_exclusions(&mut query, &request);
            query.push(" ORDER BY d.updated_sequence DESC, d.document_id ASC LIMIT ");
            query.push_bind(i64::try_from(limit)?);
            query.build().fetch_all(&self.pool).await?
        };
        let mut candidates = rows
            .into_iter()
            .map(|row| {
                let searchable_text = row.get::<String, _>("searchable_text");
                Ok(crate::memory::RecallSearchCandidate {
                    searchable_text: searchable_text.clone(),
                    hit: RecallSearchHit {
                        document_kind: recall_kind_from_str(
                            &row.get::<String, _>("document_kind"),
                        )?,
                        document_id: row.get("document_id"),
                        revision: u64::try_from(row.get::<i64, _>("revision"))?,
                        retired: row.get::<i64, _>("retired") != 0,
                        score: row.get("score"),
                        preview: if terms.is_empty() {
                            row.get("preview")
                        } else {
                            crate::memory::recall_match_preview(
                                &searchable_text,
                                &terms,
                                &row.get::<String, _>("preview"),
                            )
                        },
                        updated_sequence: u64::try_from(row.get::<i64, _>("updated_sequence"))?,
                        occurred_at: row
                            .get::<Option<String>, _>("timestamp")
                            .map(|timestamp| parse_time(&timestamp)),
                    },
                })
            })
            .collect::<Result<Vec<_>, Box<dyn std::error::Error + Send + Sync>>>()?;
        if writable::is_branch(&request.context_id) {
            candidates.extend(
                branch::branch_candidates(
                    &self.pool,
                    &request,
                    &terms,
                    phrase,
                    normalized_query.unwrap_or_default(),
                    candidate_limit,
                )
                .await?,
            );
        }
        let mut matches = crate::memory::rank_recall_candidates(
            candidates,
            &terms,
            phrase,
            normalized_query.unwrap_or_default(),
            if chronological {
                candidate_limit
            } else {
                limit
            },
        );
        if chronological {
            matches.sort_by(|left, right| {
                right
                    .updated_sequence
                    .cmp(&left.updated_sequence)
                    .then_with(|| left.document_id.cmp(&right.document_id))
            });
            matches.truncate(limit);
        }
        Ok(matches)
    }

    async fn replace_recall_documents(
        &self,
        context_id: &str,
        documents: &[RecallDocument],
    ) -> Result<RecallIndexAudit, Box<dyn std::error::Error + Send + Sync>> {
        if documents
            .iter()
            .any(|document| document.context_id != context_id)
        {
            return Err("Recall rebuild document 属于错误的 Context".into());
        }
        let mut tx = self.begin_context_write_transaction().await?;
        // `documents` is a snapshot assembled before this transaction. A
        // Event/Mind commit may therefore enqueue a newer intent after the
        // snapshot was read but before we acquire SQLite's Writer. Preserve
        // every transactional Outbox row: replay is idempotent and
        // updated-sequence/generation fencing prevents an older intent from
        // replacing newer materialized state. Deleting the Outbox here would
        // permanently lose facts committed concurrently with rebuild.
        sqlx::query("DELETE FROM recall_documents WHERE context_id = ?")
            .bind(context_id)
            .execute(&mut *tx)
            .await?;
        for document in documents {
            if writable_index::shared_doc(document) {
                continue;
            }
            upsert_recall_document_in_transaction(&mut tx, document).await?;
        }
        tx.commit().await?;
        self.inspect_recall_index(context_id).await
    }

    async fn inspect_recall_index(
        &self,
        context_id: &str,
    ) -> Result<RecallIndexAudit, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT document_kind, COUNT(*) AS count
               FROM recall_documents WHERE context_id = ? GROUP BY document_kind"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        let mut event_documents = 0;
        let mut frame_documents = 0;
        for row in rows {
            match row.get::<String, _>("document_kind").as_str() {
                "event" => event_documents = u64::try_from(row.get::<i64, _>("count"))?,
                "frame" => frame_documents = u64::try_from(row.get::<i64, _>("count"))?,
                _ => {}
            }
        }
        if writable::is_branch(context_id) {
            let (shared_events, shared_frames) =
                branch::branch_counts(&self.pool, context_id).await?;
            event_documents += shared_events;
            frame_documents += shared_frames;
        }
        Ok(RecallIndexAudit {
            context_id: context_id.to_string(),
            capability: sqlite_recall_capability(&self.pool).await?,
            event_documents,
            frame_documents,
        })
    }

    async fn project_recall_outbox_batch(
        &self,
        worker_id: &str,
        limit: usize,
    ) -> Result<RecallProjectionBatch, Box<dyn std::error::Error + Send + Sync>> {
        let claims = claim_sqlite_recall_outbox(&self.pool, worker_id, limit).await?;
        let mut result = RecallProjectionBatch {
            claimed: claims.len(),
            ..RecallProjectionBatch::default()
        };
        if claims.is_empty() {
            return Ok(result);
        }
        for claim in claims {
            match materialize_sqlite_recall_claim(&self.pool, &claim).await {
                Ok(document) => {
                    let transaction_started = std::time::Instant::now();
                    let mut tx = self.pool.begin().await?;
                    let transaction_open_elapsed = transaction_started.elapsed();
                    let finished =
                        finish_sqlite_recall_claim(&mut tx, &claim, document.as_ref()).await?;
                    if finished {
                        if document.is_some() {
                            result.projected += 1;
                        } else {
                            result.skipped += 1;
                        }
                    } else {
                        result.skipped += 1;
                    }
                    let commit_started = std::time::Instant::now();
                    tx.commit().await?;
                    let commit_elapsed = commit_started.elapsed();
                    if transaction_open_elapsed >= std::time::Duration::from_millis(500)
                        || commit_elapsed >= std::time::Duration::from_millis(500)
                    {
                        tracing::warn!(
                                    context_id = %claim.context_id,
                                    document_kind = %claim.document_kind.as_str(),
                                    document_id = %claim.document_id,
                                    generation = claim.generation,
                                    transaction_open_ms = transaction_open_elapsed.as_millis(),
                                    commit_ms = commit_elapsed.as_millis(),
                        event_code = "memory.sqlite.recall_projection.transaction_slow",
                        "Recall Projection transaction stage took too long"
                                );
                    } else {
                        tracing::debug!(
                                    context_id = %claim.context_id,
                                    document_kind = %claim.document_kind.as_str(),
                                    document_id = %claim.document_id,
                                    generation = claim.generation,
                                    transaction_open_ms = transaction_open_elapsed.as_millis(),
                                    commit_ms = commit_elapsed.as_millis(),
                        event_code = "memory.sqlite.recall_projection.transaction_committed",
                        "Recall Projection transaction committed"
                                );
                    }
                }
                Err(error) => {
                    let now = Utc::now();
                    let attempts = sqlx::query_scalar::<_, i64>(
                        r#"SELECT attempts FROM recall_projection_outbox
                           WHERE context_id = ? AND document_kind = ? AND document_id = ?
                             AND generation = ? AND claimed_by = ?"#,
                    )
                    .bind(&claim.context_id)
                    .bind(claim.document_kind.as_str())
                    .bind(&claim.document_id)
                    .bind(i64::try_from(claim.generation)?)
                    .bind(&claim.claim_token)
                    .fetch_optional(&self.pool)
                    .await?
                    .unwrap_or(0);
                    let backoff_secs = 1_i64 << u32::try_from(attempts.clamp(0, 6))?;
                    sqlx::query(
                        r#"UPDATE recall_projection_outbox
                           SET status = 'pending', attempts = attempts + 1,
                               available_at = ?, claimed_by = NULL, claim_expires_at = NULL,
                               last_error = ?, updated_at = ?
                           WHERE context_id = ? AND document_kind = ? AND document_id = ?
                             AND generation = ? AND claimed_by = ?"#,
                    )
                    .bind(
                        (now + chrono::Duration::seconds(backoff_secs))
                            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
                    )
                    .bind(error.to_string())
                    .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
                    .bind(&claim.context_id)
                    .bind(claim.document_kind.as_str())
                    .bind(&claim.document_id)
                    .bind(i64::try_from(claim.generation)?)
                    .bind(&claim.claim_token)
                    .execute(&self.pool)
                    .await?;
                    result.failed += 1;
                }
            }
        }
        Ok(result)
    }
}
